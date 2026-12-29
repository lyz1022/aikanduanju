package cn.aikanduanju.tv;

import java.util.UUID;
import java.util.concurrent.Executor;
import org.json.JSONObject;

// 主线程只做单调时钟和事件调度。串行发送累计值，暂停和缓冲均不计时，不依赖进度的十秒门槛。
final class Viewing {
    static final String PATH="/api/tv/viewing/pulse";
    static final String DAILY="今天的观看时间已用完";
    static final String WINDOW="当前不在允许观看的时段";
    static final String UNAVAILABLE="暂时无法播放，请检查连接后重试";
    static final long STEP=5000, GRACE=4000;
    interface Ui {
        long now();
        void post(Runnable task,long delay);
        void cancel(Runnable task);
        void stop(String reason);
        void denied();
    }
    interface Sender { JSONObject send(JSONObject data)throws Exception; }
    private final Ui ui;
    private final Sender sender;
    private final Executor serial;
    private final String source,id,title;
    private final boolean adult;
    private boolean active,limited,closed,blocked,previewing;
    private String session;
    private long seq,issued,played,episodeStart,last;
    // 剩余时长随真实播放减少，时段按截止时刻计算，电视本地日期和进度条不参与。
    private long daily=Long.MAX_VALUE,window=Long.MAX_VALUE,verified=Long.MAX_VALUE;
    private final Runnable beat=()->{
        if(active&&!closed&&!blocked){
            advance();
            if(check())send(true);
        }
    };
    private final Runnable alarm=()->{if((active||previewing)&&!closed&&!blocked){advance();check();}};

    Viewing(Ui ui,Executor serial,Sender sender,boolean limited,String source,String id,String title,boolean adult){
        this.ui=ui;this.sender=sender;this.serial=serial;
        this.limited=limited;this.source=source;this.id=id;this.title=title;this.adult=adult;
        if(limited)verified=GRACE;
    }
    private void advance(){
        long now=ui.now();
        if(active)played+=Math.max(0,now-last);
        last=now;
    }
    void episode(){
        running(false);
        session=UUID.randomUUID().toString();
        seq=0;
        episodeStart=played;
    }
    void running(boolean play){
        if(closed||blocked||play==active)return;
        advance();
        active=play;
        ui.cancel(beat);
        ui.cancel(alarm);
        if(!active){
            send(false);
            check();
        }else if(check())send(true);
    }
    boolean blocked(){return blocked;}
    // Scrubbing pauses actual watch time. Wall-clock restrictions still apply
    // even when every frame is already buffered and no new GET is needed.
    boolean preview(boolean visible){
        if(closed||blocked)return false;
        if(previewing==visible)return true;
        previewing=visible;
        if(!visible&&!active){ui.cancel(alarm);return true;}
        advance();
        return check();
    }
    void close(){
        running(false);
        closed=true;
        ui.cancel(beat);ui.cancel(alarm);
    }
    private boolean check(){
        ui.cancel(alarm);
        if(!limited)return true;
        if(played>=daily)stop(DAILY);
        else if(last>=window)stop(WINDOW);
        else if(played>=verified)stop(UNAVAILABLE);
        else if(active)ui.post(alarm,Math.min(Math.min(daily-played,window-last),verified-played));
        else if(previewing&&window<Long.MAX_VALUE)ui.post(alarm,window-last);
        return !blocked;
    }
    private void stop(String reason){
        if(closed||blocked)return;
        blocked=true;
        ui.cancel(beat);ui.cancel(alarm);
        if(active){active=false;send(false);}
        ui.stop(reason);
    }
    private void send(boolean playing){
        final String key=session;
        final long order=++seq,request=++issued,at=last,total=played,elapsed=played-episodeStart;
        if(playing)ui.post(beat,STEP);
        serial.execute(()->{
            try{
                JSONObject b=new JSONObject().put("session",key).put("seq",order).put("active",playing)
                    .put("elapsedMs",elapsed).put("source",source).put("id",id).put("title",title).put("adult",adult);
                JSONObject reply=sender.send(b);
                ui.post(()->accept(reply,request,at,total),0);
            }catch(Station.Limit limit){
                ui.post(()->stop(limit.getMessage()),0);
            }catch(Station.Denied expired){
                ui.post(()->{if(!closed&&!blocked)ui.denied();},0);
            }catch(Exception failure){
                ui.post(()->{if(limited&&request==issued)stop(UNAVAILABLE);},0);
            }
        });
    }
    private static long duration(JSONObject data,String name){
        if(data.has(name)&&data.isNull(name))return Long.MAX_VALUE;
        Object value=data.opt(name);
        if(!(value instanceof Long||value instanceof Integer))return -1;
        long n=((Number)value).longValue();
        return n>=0&&n<=Long.MAX_VALUE/2?n:-1;
    }
    private void accept(JSONObject result,long request,long at,long total){
        if(closed||blocked)return;
        if(Boolean.FALSE.equals(result.opt("allowed"))){
            String reason=result.optString("reason");
            stop("daily".equals(reason)?DAILY:"window".equals(reason)?WINDOW:UNAVAILABLE);
            return;
        }
        if(request!=issued)return;
        long left=duration(result,"remainingMs"),until=duration(result,"untilMs");
        if(!Boolean.TRUE.equals(result.opt("allowed"))||!(result.opt("limited") instanceof Boolean)||
            left<0||until<0){
            if(limited||result.optBoolean("limited"))stop(UNAVAILABLE);
            return;
        }
        limited=result.optBoolean("limited");
        // 服务端发现截止点跨日时返回 null。午夜由服务端重算，不能沿用前一日余量。
        daily=until==left&&until<Long.MAX_VALUE?total+until:Long.MAX_VALUE;
        window=until<left?at+until:Long.MAX_VALUE;
        verified=limited?total+STEP+GRACE:Long.MAX_VALUE;
        advance();
        check();
    }
}
