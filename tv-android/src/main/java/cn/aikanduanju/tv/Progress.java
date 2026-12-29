package cn.aikanduanju.tv;

import java.util.concurrent.Executor;
import org.json.JSONObject;

// A session begins on actual playback. The serial worker preserves the order of progress and close events.
final class Progress {
    private final Executor serial;
    private final Station station;
    private final Library.Season season;
    private final Library.Episode ep;
    private final int index;
    private final Station.Rejection rejected;
    private final Vault vault;
    boolean local;
    final Remote.Clock clock = new Remote.Clock();
    private boolean started, inactive, blocked;
    private String session;
    private int sequence;
    private long version;

    Progress(Executor serial,Vault vault,Station station,Library.Season season,Library.Episode ep,int index,Station.Rejection rejected) {
        this.vault=vault;
        this.serial=serial;
        this.station=station;
        this.season=season;
        this.ep=ep;
        this.index=index;
        this.rejected=rejected;
    }
    void running(boolean playing,long now) {
        clock.running(playing,now);
        if(!playing)return;
        inactive=false;
        if(started)return;
        started=true;
        if(station.user.isEmpty())return;
        serial.execute(()->{
            try {
                JSONObject b=new JSONObject().put("source",season.source).put("id",season.id)
                    .put("episodeId",ep.id).put("device","tv");
                JSONObject response=station.call("POST","/api/me/play-sessions",b);
                session=response.getString("session");
                version=response.getLong("version");
            } catch(Station.Limit limit) { block(limit.getMessage()); }
            catch(Station.Denied expired) { block(null); }
            catch(Exception disconnected){ /* Do not write account progress without a valid session. */ }
        });
    }

    private void block(String limit) {
        if (!blocked) rejected.reject(limit);
        blocked=true;
    }
    private JSONObject identity(boolean active) throws Exception {
        return new JSONObject().put("session",session).put("version",version).put("seq",++sequence).put("active",active);
    }

    void save(long now,long pos,long duration,boolean ended,boolean active) {
        long elapsed=clock.elapsed(now);
        if (!started || !active && inactive) return;
        inactive=!active;
        boolean record=elapsed>10000 && duration>0 && pos>=0;
        long at=System.currentTimeMillis();
        if(record) {
            ep.position=Math.min(pos,duration);
            ep.durationMs=duration;
            ep.when=at;
            ep.complete=ended || pos>=duration*.95;
            season.resumeId=ep.id;
            season.resumeNumber=ep.number;
            season.resumeMs=ep.position;
            season.resumeDurationMs=duration;
            season.ratio=ep.position/(double)duration;
            season.lastPlayed=at;
        }
        if (!record && (active || station.user.isEmpty())) return;
        final boolean offline=local;
        serial.execute(()->{
            if (blocked || !station.user.isEmpty() && (session==null || version<1)) return;
            try {
                if(record) {
                    JSONObject play=station.user.isEmpty()?null:identity(active);
                    JSONObject b=new JSONObject().put("source",season.source).put("seriesId",season.id)
                        .put("id",ep.id).put("pos",Math.min(pos,duration)/1000.0).put("dur",duration/1000.0)
                        .put("ended",ended).put("watchedMs",elapsed).put("play",play);
                    if (!station.user.isEmpty() && offline)station.call("POST","/api/offline/progress",b);
                    b.put("id",season.id).put("episodeId",ep.id).put("epIdx",index).put("epName",ep.name)
                        .put("adult",season.mature).put("lineIdx",0).put("lineName",offline?"本地播放":"在线播放")
                        .put("at",at);
                    if (station.user.isEmpty()) {
                        // No credentials, images or names in the guest journal. Unlisted content cannot appear as a stale card.
                        vault.watch(station,b);
                    } else {
                        b.put("title",season.title).put("cover",season.online?"":season.poster);
                        station.call("PUT","/api/me/history",b);
                    }
                }
            } catch(Station.Limit limit) { block(limit.getMessage()); }
            catch(Station.Denied expired) { block(null); }
            catch(Exception disconnected) { /* Keep playback available during a transient reporting failure. */ }
            if (!active && !station.user.isEmpty() && !blocked) try {
                station.call("POST","/api/me/play-sessions/status",identity(false));
            } catch(Station.Limit limit) { block(limit.getMessage()); }
            catch(Station.Denied expired) { block(null); } catch(Exception disconnected) { /* Server expires inactive sessions. */ }
        });
    }
}
