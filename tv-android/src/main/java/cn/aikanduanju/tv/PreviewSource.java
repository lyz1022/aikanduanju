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

    private PreviewSource(long position,String url,boolean playlist) {
        start=position;
        end=start+LENGTH_MS;
        path=url;
        hls=playlist;
    }

    static boolean eligible(Directory policy,Library.Season season){
        return policy!=null && !policy.limited && !season.mature && season.resumable() &&
            !season.resumeId.isEmpty() && season.resumeMs>=0 && season.resumeMs<Long.MAX_VALUE/1000-LENGTH_MS &&
            season.ratio<.95 && (season.online?policy.online(season.source):policy.local(season.source));
    }

    static PreviewSource resolve(Station read,Directory policy,Library.Season season)throws Exception {
        return resolve(read,policy,season,null);
    }
    static PreviewSource resolve(Station read,Directory policy,Library.Season season,Library.Detail verified)throws Exception {
        if(!eligible(policy,season))throw new Station.Denied();
        String id=season.resumeId;
        long offset=season.resumeMs;
        boolean useTicket=season.online;
        // A grouped local card can now point to an episode available only online.
        // The settled catalogue must identify the exact saved ID; never preview its successor.
        if(verified!=null){
            int saved=verified.saved(season);
            if(saved<0||verified.continuation(season)!=saved)throw new IOException("当前分集无法预览");
            useTicket=verified.episodes.get(saved).online;
        }
        if(useTicket){
            Directory.Video ticket=policy.play(read,season,id);
            Directory.Variant selected=ticket.options.get(0);
            return new PreviewSource(offset,selected.path,selected.hls);
        }
        Library.Detail detail=new Library.Detail(read.season(season,policy));
        int index=detail.index(id);
        if(index<0 || detail.orderPending)throw new IOException("本地续看分集暂不可用");
        Library.Episode ep=detail.episodes.get(index);
        if(ep.when>season.lastPlayed){
            if(ep.complete)throw new IOException("当前分集已看完");
            offset=ep.position;
        }
        if(offset<0||offset>=Long.MAX_VALUE/1000-LENGTH_MS)throw new IOException("无效续看位置");
        return new PreviewSource(offset,ep.file,false);
    }
}
