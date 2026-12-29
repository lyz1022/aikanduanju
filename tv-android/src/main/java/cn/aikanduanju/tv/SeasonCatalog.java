package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import java.util.concurrent.Executor;
import org.json.JSONObject;
import static cn.aikanduanju.tv.Library.*;

// Per-request projection. No ticket, response or member-specific catalogue is cached.
final class SeasonCatalog {
    private final Directory policy;
    private final Season checked,copy;
    private final boolean online;
    private Detail disk;
    private JSONObject row;
    private IOException outage;

    private SeasonCatalog(Directory policy,Season target,Map<String,Season> localSeasons)throws IOException{
        this.policy=policy;
        online=policy.online(target.source)&&(!target.mature||policy.adult);
        boolean local=policy.local(target.source)&&(!target.mature||policy.localAdult);
        if(target.online?!online:!local)throw new Station.Denied();
        if(target.source.isEmpty()||target.id.isEmpty())throw conflict();
        checked=target.copy();
        Season item=target.online?localSeasons.get(target.key()):target;
        copy=local&&item!=null&&!item.online&&item.mature==target.mature?item.copy():null;
        if(copy!=null&&!checked.sameSeason(copy))throw conflict();
    }

    // The caller checks the page, station and permission snapshot again before
    // applying the result. Directory.load may identify a season, so give it a copy.
    static Detail load(Station station,Directory policy,Show show,Season target,
            Map<String,Season> localSeasons)throws Exception{
        SeasonCatalog visit=new SeasonCatalog(policy,target,localSeasons);
        if(visit.copy!=null)visit.local(station);
        if(visit.online)visit.remote(station);
        return visit.merge(show);
    }
    private void local(Station station)throws Exception{
        JSONObject local=station.season(copy,policy);
        Season current=new Season(local);
        if(!current.sameSeason(copy)||!current.sameSeason(checked))throw conflict();
        if(!station.user.isEmpty()){
            checked.absorb(copy);
            checked.absorb(current);
        }else if(current.seasonKnown)checked.identify(local);
        disk=new Detail(local);
    }
    // Only the immutable source and series ID are used by the parallel request.
    // Validate the response after the disk identity and season number are known.
    private void remote(Station station)throws Exception{
        try{row=policy.seasonRow(station,checked);}
        catch(IOException failure){
            if(!FavoriteCatalog.catalogUnavailable(failure)&&!(failure instanceof Directory.Throttled)
                    &&!(failure instanceof java.net.SocketException)
                    &&!(failure instanceof java.net.UnknownHostException)&&!(failure instanceof java.io.EOFException))throw failure;
            outage=failure;
        }
    }
    private Detail merge(Show show)throws Exception{
        if(outage!=null&&(disk==null||disk.episodes.isEmpty()))throw outage;
        Detail remote=row==null?null:policy.load(show,checked,row);
        boolean partial=online&&(remote==null||remote.episodes.isEmpty()&&remote.invalidIds.isEmpty())
            &&disk!=null&&!disk.episodes.isEmpty();
        return new Detail(checked,disk,remote,partial);
    }

    // A detail entering the UI may immediately receive progress writes. Keep its
    // checked season and mutable episodes separate from the worker's final merge.
    private Detail localOnly(){
        if(!online||checked.online||disk==null||disk.episodes.isEmpty()||disk.orderPending
                ||!disk.ambiguous.isEmpty()||!disk.invalidIds.isEmpty())return null;
        return new Detail(checked.copy(),new Detail(disk.localRow),null,true,true);
    }

    // UI thread only. Carry newer positions across the change of index, never
    // across an episode ID/number conflict. Do this before applying season marks.
    static void carryProgress(Detail from,Detail to){
        Map<String,Episode> prior=new HashMap<>();
        for(Episode episode:from.episodes)prior.put(episode.id,episode);
        for(Episode episode:to.episodes){
            Episode saved=prior.get(episode.id);
            if(saved!=null)episode.takeProgress(saved);
        }
    }

    // One request may move from the focused card to its detail screen. A
    // finished catalogue is never reused as a grant for another visit.
    static final class Read {
        interface Result {void ready(Detail data,Exception failure);}
        interface Local {void ready(Detail detail);}
        private final Station origin,reader;
        private final SeasonCatalog visit;
        private final Season target;
        private final Show show;
        private final long stamp;
        private final Executor ui;
        private volatile boolean cancelled;
        private Result listener;
        private int pending;
        private volatile boolean failed;
        private volatile Detail early;
        private volatile Local localListener;
        long localMs,onlineMs;

        Read(Station origin,Directory policy,Show show,Season target,Map<String,Season> local,Executor ui)
                throws IOException{
            this.origin=origin;this.target=target;this.show=show;this.ui=ui;
            stamp=target.lastPlayed;
            visit=new SeasonCatalog(policy,target,local);
            // A locally playable season no longer needs the short blocking
            // deadline. Let the background response finish at the normal timeout.
            reader=origin.catalogue(target.online&&visit.copy!=null&&visit.copy.ready>0);
            pending=(visit.copy!=null?1:0)+(visit.online?1:0);
        }
        // Ownership changes only on the UI thread, including the interval
        // between completion on the worker and delivery on the UI thread.
        boolean matches(Station site,Directory policy,Season season){
            return !cancelled&&listener!=null&&site==origin&&policy==visit.policy
                &&target==season&&stamp==season.lastPlayed;
        }
        void listen(Result next){listener=next;}
        // Only an opened detail subscribes. A focus prefetch cannot start playback.
        void onLocal(Local receiver){
            localListener=receiver;
            showLocal();
        }
        private void showLocal(){
            if(localListener==null||early==null||cancelled||failed||listener==null)return;
            Local receiver=localListener;
            localListener=null;
            receiver.ready(early);
        }
        void start(Executor workers,Result first){
            listen(first);
            if(visit.copy!=null)workers.execute(()->fetch(true));
            if(visit.online)workers.execute(()->fetch(false));
        }
        void cancel(){cancelled=true;listener=null;localListener=null;reader.cancel();}
        private void fetch(boolean local){
            synchronized(this){if(cancelled||failed)return;}
            long began=System.nanoTime();
            try{
                if(local)visit.local(reader);else visit.remote(reader);
                boolean complete;
                synchronized(this){
                    long elapsed=(System.nanoTime()-began)/1000000;
                    if(local)localMs=elapsed;else onlineMs=elapsed;
                    if(cancelled||failed)return;
                    complete=--pending==0;
                    if(!complete&&local)early=visit.localOnly();
                }
                if(complete)deliver(visit.merge(show),null);
                else if(local&&early!=null&&localListener!=null)ui.execute(this::showLocal);
            }catch(Exception failure){
                synchronized(this){
                    if(cancelled||failed)return;
                    failed=true;
                }
                reader.cancel();
                deliver(null,failure);
            }
        }
        private void deliver(Detail data,Exception failure){
            ui.execute(()->{
                Result receiver=listener;
                listener=null;localListener=null;
                if(!cancelled&&receiver!=null)receiver.ready(data,failure);
            });
        }
    }

    private static IOException conflict(){return new IOException("剧集信息已变化，请返回后重试");}

    // A shared ID uses the TV play endpoint, which rechecks the local file and
    // chooses the authorised medium at playback time. A disk-only ID stays local.
    static void combine(Detail result,Detail disk,Detail remote){
        Map<String,Episode> byId=new LinkedHashMap<>();
        for(Detail data:new Detail[]{disk,remote}){
            if(data==null)continue;
            result.ambiguous.addAll(data.ambiguous);
            result.invalidIds.addAll(data.invalidIds);
            for(Episode entry:data.episodes){
                Episode prior=byId.put(entry.id,entry);
                if(prior==null)continue;
                if(prior.number!=entry.number){
                    result.invalidIds.add(entry.id);
                    result.ambiguous.add(prior.number);
                    result.ambiguous.add(entry.number);
                }else entry.takeProgress(prior);
            }
        }
        Set<Integer> numbers=new HashSet<>();
        Episode movie=null;
        for(Episode entry:byId.values()){
            if(result.invalidIds.contains(entry.id)){
                result.ambiguous.add(entry.number);
                continue;
            }
            if(entry.number==0){movie=entry;continue;}
            if(!numbers.add(entry.number))result.ambiguous.add(entry.number);
            result.episodes.add(entry);
        }
        Collections.sort(result.episodes,(a,b)->Integer.compare(a.number,b.number));
        if(movie!=null)result.episodes.add(movie);
    }
}
