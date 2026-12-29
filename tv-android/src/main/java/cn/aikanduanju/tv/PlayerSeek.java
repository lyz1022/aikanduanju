package cn.aikanduanju.tv;

final class PlayerSeek {
    static final int HOLD_MS=300, PREPARE_MS=80;
    private long pressedAt=-1,shownAt;
    long origin,duration;
    private boolean consumeBack;
    int direction;
    boolean resume;
    boolean pending(){return pressedAt>=0;}
    long prepareDelay(long uptime){return Math.max(0,pressedAt+PREPARE_MS-uptime);}
    long holdDelay(long uptime){return Math.max(0,pressedAt+HOLD_MS-uptime);}
    void cancel(){pressedAt=-1;}
    boolean start(long position,long length,int sign,long eventTime,boolean playing){
        if(pending()||position<0||length<=100||eventTime<0||Math.abs(sign)!=1)return false;
        origin=position;
        direction=sign;
        duration=length;
        pressedAt=shownAt=eventTime;
        resume=playing;
        return true;
    }
    // The direction key may be released before the matching Back key-up.
    // Consume that release even after the seek overlay has already closed.
    boolean back(boolean down,boolean repeat){
        if(down&&!repeat)consumeBack=pending();
        boolean handled=consumeBack;
        if(!down)consumeBack=false;
        return handled;
    }
    private long target(long distance){
        return Math.max(0,Math.min(duration-100,origin+direction*distance));
    }
    // Use the Android key event uptime clock. The pointer is independent of
    // remote repeat rate, rendering cadence and the playback speed setting.
    long preview(long uptime){
        if(!pending())return -1;
        shownAt=Math.max(shownAt,uptime);
        long held=shownAt-pressedAt-HOLD_MS;
        return held<=0?origin:target(Math.round(held*Math.min(8d,duration/20000d)));
    }
    long release(long eventTime){
        if(!pending())return -1;
        // Some remotes reuse the key-down timestamp on release.
        long result=Math.max(shownAt,eventTime)-pressedAt<HOLD_MS?target(15000):preview(eventTime);
        cancel();
        return result;
    }
    static int move(int i,int count,int d,boolean horizontal,boolean page,int columns,int batch){
        if(page)return Remote.page(i,d,count,batch);
        int target=i+(horizontal?d:d*columns);
        if(target<0||target>=count&&i/batch==(count-1)/batch)return i;
        return Math.min(count-1,target);
    }
    static int picture(int i,int d,boolean horizontal,int count){
        int[] rows={0,2,4,7,10,count};
        int y=0;while(i>=rows[y+1])y++;
        if(horizontal)return Math.max(rows[y],Math.min(rows[y+1]-1,i+d));
        int n=y+d;
        return n<0||n>=5||rows[n]>=count?i:Math.min(rows[n+1]-1,rows[n]+i-rows[y]);
    }
}
