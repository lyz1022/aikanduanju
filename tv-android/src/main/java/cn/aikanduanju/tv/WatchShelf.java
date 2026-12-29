package cn.aikanduanju.tv;

import org.json.*;
import java.util.*;
import static cn.aikanduanju.tv.Library.*;

// Owned by exactly one authorized library. History and shelf may use different
// objects for the same season; a display group is never a playback identity.
final class WatchShelf {
    final Map<String,JSONObject> marks=new LinkedHashMap<>();
    final Map<String,Season> local=new HashMap<>();
    final Map<String,Show> remote=new LinkedHashMap<>();
    private final List<Show> all;
    private final Directory account;
    private Season checked;
    private Detail detail;
    private long stamp;
    private String episode;
    private long position;
    private Show next;
    HiddenHistory hidden=new HiddenHistory("",null,null);

    WatchShelf(Directory account,List<Show> items,JSONArray history){
        this.account=account; all=items;
        for(int i=0;i<history.length();i++){
            JSONObject row=history.optJSONObject(i);
            if(!account.allowed(row)||row.optString("episodeId").isEmpty())continue;
            String sid=row.optString("source"), id=row.optString("id");
            if(id.isEmpty()||!account.local(sid)&&!account.online(sid))continue;
            String key=sid+"\n"+id;
            JSONObject other=marks.get(key);
            if(other==null||other.optLong("at")<row.optLong("at"))marks.put(key,row);
        }
        for(Show show:items)for(Season s:show.seasons){
            local.put(s.key(),s);
            s.apply(marks.get(s.key()));
        }
        for(JSONObject row:marks.values()){
            String sid=row.optString("source");
            if(!account.online(sid)||local.containsKey(sid+"\n"+row.optString("id")))continue;
            try{
                List<Show> found=account.shows(sid,new JSONArray().put(row));
                if(!found.isEmpty()){
                    Show item=found.get(0);
                    item.latest().apply(row);
                    remote.put(item.key,item);
                }
            }catch(JSONException invalid){ /* Invalid history cannot be a play target. */ }
        }
    }

    List<Show> history(){return hidden.filter(Library.history(all,remote.values()));}
    Show first(){
        for(Show show:history())if(show.latest().resumable())return show;
        return null;
    }

    void project(Show show){
        for(Season target:show.seasons){
            if(!target.online||!account.online(target.source))continue;
            target.apply(marks.get(target.key()));
            Season stored=local.get(target.key());
            if(stored==null&&remote.containsKey(target.key()))stored=remote.get(target.key()).latest();
            if(stored!=null&&stored.mature==target.mature)target.absorb(stored);
            if(matches(target))target.absorb(checked);
        }
    }

    // This is display data only. Every play or new visit loads current rights and media again.
    void remember(Season s,Detail d){
        checked=s;detail=d;stamp=s.lastPlayed;episode=s.resumeId;position=s.resumeMs;
    }
    private boolean matches(Season s){
        return s.sameSeason(checked)
            &&stamp==s.lastPlayed&&stamp==checked.lastPlayed&&position==s.resumeMs&&episode.equals(s.resumeId);
    }
    Detail verified(Season s){return matches(s)?detail:null;}
    Show following(){return next!=null&&!hidden.hidden(next.latest())&&matches(next.latest())?next:null;}

    // Only one settled candidate is read before the first frame. Never walk the
    // user's history issuing per-card requests or obtain a playback ticket here.
    void prepare(Station station)throws Station.Denied{
        Show show=first();
        if(show==null){
            for(Show prior:history())if(prior.latest().completed()){show=prior;break;}
        }
        if(show==null)return;
        Season season=show.latest();
        if(season.resumable()&&season.resumeNumber>0&&!season.online&&!account.online(season.source))return;
        try{
            Detail d=SeasonCatalog.load(station,account,show,season,local);
            d.apply(season,station.user.isEmpty());
            remember(season,d);
            if(season.completed()&&d.continuation(season)>=0)next=show;
        }catch(Station.Denied denied){throw denied;}
        catch(Exception unavailable){ /* Keep the authorized shelf and allow manual retry. */ }
    }

    List<Show> featuredHistory(){
        List<Show> rows=history();
        if(checked!=null&&detail!=null&&!detail.partial&&detail.continuation(checked)<0){
            Iterator<Show> it=rows.iterator();
            while(it.hasNext())if(matches(it.next().latest()))it.remove();
        }
        return rows;
    }
}
