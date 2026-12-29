package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.Arrays;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import okhttp3.*;

/**
 * One immediately adjacent episode, scoped to this player's immutable selection.
 * Online: prepare the authorized ticket, never request a transcode or open a viewing session.
 * Local original: open one continuous response and prime a bounded buffer. Never splice files.
 */
final class NextEpisode {
    static final long WINDOW=5000, LIFETIME=7200;
    private static final int PREFIX=4096;
    private final Station station,reader;
    private final Directory policy;
    private final Library.Season season;
    private final Library.Episode episode;
    private final long created;
    private final boolean original;
    private volatile boolean cancelled;
    private volatile Directory.Video video;
    private Call stream;
    private Response response;
    private byte[] prefix;
    private boolean claimed;
    private volatile boolean consumed;

    NextEpisode(Station station,Directory policy,Library.Season season,Library.Episode episode,long now,boolean original){
        this.station=station;this.policy=policy;this.season=season;this.episode=episode;
        reader=station.preview();created=now;this.original=original;
    }
    static boolean eligible(Directory policy,Library.Season s,Library.Episode e){
        return policy!=null&&!policy.limited&&!s.mature&&e.number>0&&!e.id.isEmpty()
            &&(e.online?policy.online(s.source):policy.local(s.source)&&Library.isFile(e.file));
    }
    static boolean inWindow(long duration,long pos,float speed){
        return pos>=0&&duration>pos&&speed>0&&(duration-pos)<=WINDOW*speed;
    }
    boolean matches(Station site,Directory account,Library.Season s,Library.Episode e,long now){
        return !cancelled&&now>=created&&now-created<=LIFETIME
            &&site==station&&policy==account&&s==season&&episode==e&&eligible(account,s,e);
    }
    Directory.Video ticket(){return cancelled?null:video;}
    void start(Executor io){
        if(!eligible(policy,season,episode))return;
        io.execute(()->{
            if(cancelled)return;
            try{
                String path=episode.file;
                if(episode.online){
                    Directory.Video result=policy.play(reader,season,episode);
                    if(cancelled)return;
                    video=result;
                    if(!result.local)return;
                    path=result.options.get(0).path;
                }
                if(!original||!Library.isFile(path)||!policy.local(season.source))return;
                // No range stitching and no file cache. A call timeout on the preview client
                // must not terminate a stream that has been handed to the actual player.
                Request request=new Request.Builder().url(station.address()+path)
                    .header("Accept-Encoding","identity").build();
                Call call=reader.http.newBuilder().callTimeout(0,TimeUnit.MILLISECONDS).build().newCall(request);
                synchronized(this){
                    if(cancelled||claimed)return;
                    stream=call;
                }
                Response opened=call.execute();
                try{
                    ResponseBody body=opened.body();
                    if(opened.code()!=200||body==null||body.contentLength()<PREFIX||body.contentType()==null
                        ||!"video".equalsIgnoreCase(body.contentType().type()))return;
                    if(!body.source().request(Math.min(body.contentLength(),65536)))return;
                    byte[] head=opened.peekBody(PREFIX).bytes();
                    synchronized(this){
                        if(!cancelled&&!claimed){
                            prefix=head;response=opened;opened=null;
                        }
                    }
                }finally{if(opened!=null)opened.close();}
            }catch(Exception ignored){
                // Optional reads cannot fail the playing episode. A real play still checks access.
            }
        });
    }
    synchronized boolean ready(){return response!=null&&!cancelled;}
    boolean consumed(){return consumed;}
    void cancel(){
        Call call;
        Response pending;
        synchronized(this){
            if(cancelled)return;
            cancelled=true;
            call=stream;stream=null;
            pending=response;response=null;
        }
        // OkHttp may drain an unread body while closing it. Never do that on the UI thread,
        // even when a neighbour is dropped between the last sample and STATE_ENDED.
        station.http.dispatcher().executorService().execute(()->{
            if(call!=null)call.cancel();
            reader.cancel();
            if(pending!=null)pending.close();
        });
    }

    /** Take the original stream only after a fresh authorization and file-identity check.
     * The station checks the managed file on each request. Fail closed on a denial or limit.
     */
    Response take(Interceptor.Chain chain,Runnable used)throws IOException{
        Request request=chain.request();
        Response held;
        synchronized(this){
            if(!ready()||claimed||!"GET".equals(request.method())||request.header("Range")!=null||
                !response.request().url().equals(request.url()))return null;
            claimed=true;held=response;response=null;
        }
        boolean transferred=false;
        try{
            Request probe=request.newBuilder().header("Range","bytes=0-"+(PREFIX-1))
                .header("Accept-Encoding","identity").build();
            Response check=chain.proceed(probe);
            if(check.code()!=206)return check;
            try(check){
                String range="bytes 0-"+(PREFIX-1)+"/"+held.body().contentLength();
                if(!range.equals(check.header("Content-Range"))||check.body()==null
                    ||check.body().contentLength()!=PREFIX||!Objects.equals(check.header("ETag"),held.header("ETag"))
                    ||!Objects.equals(check.header("Last-Modified"),held.header("Last-Modified"))
                    ||!Objects.equals(check.header("Content-Disposition"),held.header("Content-Disposition"))
                    ||!Arrays.equals(prefix,check.peekBody(PREFIX).bytes()))return null;
            }
            synchronized(this){
                if(cancelled||chain.call().isCanceled())throw new IOException("已取消换集");
                stream=null;
                transferred=true;
                consumed=true;
            }
            used.run();
            return held.newBuilder().request(request).build();
        }finally{
            if(!transferred)held.close();
        }
    }
}
