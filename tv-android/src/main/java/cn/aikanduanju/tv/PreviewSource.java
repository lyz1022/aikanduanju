package cn.aikanduanju.tv;

import java.io.IOException;

// Resolve the immutable resume point without opening a progress session or applying a detail to the shelf.
final class PreviewSource {
    static final long DWELL_MS=650, LENGTH_MS=8000;
    final long start, end;
    final String path;
    final boolean hls;

    // Moving between the history entry and its actions is one selection.
    // Only a rendered frame consumes it. Rapid navigation may cancel the dwell.
    static final class Selection {
        private int page;
        private String key,episode;
        private long position;
        private boolean played;
        boolean enter(int current,Library.Season season){
            if(page!=current||!season.key().equals(key)||!season.resumeId.equals(episode)||position!=season.resumeMs){
                page=current;key=season.key();episode=season.resumeId;position=season.resumeMs;
                played=false;
            }
            return !played;
        }
        void started(){played=true;}
    }

    private PreviewSource(Library.Season season,Library.Episode episode,String url,boolean playlist)throws IOException {
        long position=season.resumeMs,duration=season.resumeDurationMs;
        boolean complete=season.completed();
        if(episode!=null&&episode.when>season.lastPlayed){
            position=episode.position;
            duration=episode.durationMs;
            complete=episode.complete;
        }else if(episode!=null&&episode.when==season.lastPlayed&&episode.complete)complete=true;
        if(duration<=0||duration>Long.MAX_VALUE/1000||position<0||position>duration||position==0&&!complete)
            throw new IOException("无效续看位置");
        // Keep a full preview at the end, even when the saved position is exactly EOF.
        // A completed episode can still have more than eight seconds of credits left.
        long tail=Math.max(0,duration-LENGTH_MS);
        start=complete?tail:Math.min(position,tail);
        end=Math.min(duration,start+LENGTH_MS);
        path=url;
        hls=playlist;
    }

    static boolean eligible(Directory policy,Library.Season season){
        return policy!=null && !policy.limited && !season.mature && season.validPosition() &&
            season.resumeDurationMs<=Long.MAX_VALUE/1000 &&
            (season.online?policy.online(season.source):policy.local(season.source));
    }

    static PreviewSource resolve(Station read,Directory policy,Library.Season season)throws Exception {
        return resolve(read,policy,season,null);
    }
    static PreviewSource resolve(Station read,Directory policy,Library.Season season,Library.Detail verified)throws Exception {
        if(!eligible(policy,season))throw new Station.Denied();
        String id=season.resumeId;
        Library.Episode episode=null;
        // A grouped local card can now point to an episode available only online.
        // The settled catalogue must identify the exact saved ID; never preview its successor.
        if(verified!=null)episode=checked(verified,verified.saved(season));
        if(episode==null?season.online:episode.online){
            Directory.Video ticket=policy.play(read,season,id);
            Directory.Variant selected=ticket.options.get(0);
            return new PreviewSource(season,episode,selected.path,selected.hls);
        }
        org.json.JSONObject row=read.season(season,policy);
        if(!season.sameSeason(new Library.Season(row)))throw new IOException("本季信息已变化");
        Library.Detail detail=new Library.Detail(row);
        episode=checked(detail,detail.index(id));
        return new PreviewSource(season,episode,episode.file,false);
    }
    private static Library.Episode checked(Library.Detail detail,int index)throws IOException{
        if(index<0||detail.orderPending||detail.ambiguous.contains(detail.episodes.get(index).number))
            throw new IOException("当前分集无法预览");
        return detail.episodes.get(index);
    }
}
