package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import org.json.JSONObject;
import static cn.aikanduanju.tv.Library.*;

// Per-request projection. No ticket, response or member-specific catalogue is cached.
final class SeasonCatalog {
    private SeasonCatalog(){}

    // The caller checks the page, station and permission snapshot again before
    // applying the result. Directory.load may identify a season, so give it a copy.
    static Detail load(Station station,Directory policy,Show show,Season target,
            Map<String,Season> localSeasons)throws Exception{
        boolean online=policy.online(target.source)&&(!target.mature||policy.adult);
        boolean local=policy.local(target.source)&&(!target.mature||policy.localAdult);
        if(target.online?!online:!local)throw new Station.Denied();
        if(target.source.isEmpty()||target.id.isEmpty())throw conflict();
        Season checked=target.copy();
        Season copy=target.online?localSeasons.get(target.key()):target;
        Detail disk=null;
        if(local&&copy!=null&&!copy.online&&copy.mature==target.mature){
            if(!checked.sameSeason(copy))throw conflict();
            JSONObject row=station.season(copy,policy);
            Season current=new Season(row);
            if(!current.sameSeason(copy)||!current.sameSeason(checked))throw conflict();
            if(!station.user.isEmpty()){
                checked.absorb(copy);
                checked.absorb(current);
            }else if(current.seasonKnown)checked.identify(row);
            disk=new Detail(row);
        }
        if(!online)return new Detail(checked,disk,null,false);
        Detail remote;
        try{
            remote=policy.load(station,show,checked);
        }catch(IOException failure){
            if(!FavoriteCatalog.catalogUnavailable(failure)||disk==null||disk.episodes.isEmpty())throw failure;
            return new Detail(checked,disk,null,true);
        }
        boolean partial=remote.episodes.isEmpty()&&remote.invalidIds.isEmpty()&&disk!=null&&!disk.episodes.isEmpty();
        return new Detail(checked,disk,remote,partial);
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
