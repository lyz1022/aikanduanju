package cn.aikanduanju.tv;

import org.json.JSONObject;
import java.util.*;
import java.util.concurrent.*;

// Diagnostic samples contain bounded enums and elapsed time only. No retry queue or tracking ID.
final class Diagnostics {
    private static final Set<String> SOURCES=new HashSet<>(Arrays.asList(
        "hongguo","haokan","hema","huolong","niuniu","qimao","xifan","external"));
    private final ThreadPoolExecutor writer=new ThreadPoolExecutor(0,1,12,TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(6),new ThreadPoolExecutor.DiscardPolicy());
    private volatile Station station;
    private volatile long epoch;

    void configure(Station expected,JSONObject settings) {
        epoch=0;
        writer.getQueue().clear();
        station=expected;
        if(settings!=null && settings.optBoolean("enabled"))epoch=settings.optLong("epoch");
    }
    void close(){ configure(null,null); writer.shutdownNow(); }

    void sample(Station target,String provider,boolean transcode,String kind,long ms,String reason){
        sample(target,provider,transcode?"transcode":"local",kind,ms,reason);
    }

    void sample(Station target,String provider,String route,String kind,long ms,String reason){
        long version=epoch;
        if(version<1 || target!=station || ms<0 || ms>86400000L)return;
        String source=SOURCES.contains(provider)?provider:"other";
        writer.execute(()->{
            if(epoch!=version || station!=target)return;
            try {
                JSONObject body=new JSONObject().put("epoch",version).put("source",source)
                    .put("route",route).put("kind",kind);
                if(ms>0)body.put("ms",ms);
                if(reason!=null)body.put("reason",reason);
                JSONObject server=target.call("POST","/api/play-metrics/sample",body);
                if(station==target && epoch==version && (!server.optBoolean("enabled") || server.optLong("epoch")!=version))
                    epoch=0;
            } catch(Exception ignored){ /* Metrics never interrupt or delay playback. */ }
        });
    }
}
