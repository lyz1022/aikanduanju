package cn.aikanduanju.tv;

import org.json.*;
import java.util.*;
import static cn.aikanduanju.tv.Library.*;

// A version fence for one visible season, never a change to playback data.
final class HiddenHistory {
    private final String member;
    private final Map<String,Long> marks=new HashMap<>();
    private final Store store;
    interface Store {boolean save(String key,long version);}

    static String member(String site,long actor,String id){
        return site.isEmpty()||actor>=0||id.isEmpty()?"":new JSONArray().put(site).put(actor).put(id).toString();
    }
    HiddenHistory(String member,JSONObject entries,Store store){
        this.member=member;this.store=store;
        if(!member.isEmpty()&&entries!=null)for(Iterator<String> it=entries.keys();it.hasNext();){
            String k=it.next();
            if(entries.optLong(k)>0)marks.put(k,entries.optLong(k));
        }
    }
    boolean enabled(Season season){
        return !member.isEmpty()&&store!=null&&!season.mature&&season.validPosition()
            &&!season.source.isEmpty()&&!season.id.isEmpty();
    }
    synchronized boolean hidden(Season s){
        Long fence=marks.get(s.key());
        return fence!=null&&(!s.validPosition()||s.lastPlayed<=fence);
    }
    boolean set(Season s,boolean hide){
        if(!enabled(s))return false;
        String key=s.key();
        long at=hide?s.lastPlayed:0;
        if(!store.save(key,at))return false;
        synchronized(this){if(hide)marks.put(key,at);else marks.remove(key);}
        return true;
    }
    List<Show> filter(List<Show> original){
        ArrayList<Show> result=new ArrayList<>();
        for(Show show:original){
            if(!hidden(show.latest())){result.add(show);continue;}
            Show other=new Show(show.key,show.title);
            for(Season s:show.seasons)if(!hidden(s))other.seasons.add(s);
            if(!other.seasons.isEmpty()&&other.latest().lastPlayed>0)result.add(other);
        }
        Collections.sort(result,(l,r)->Long.compare(r.latest().lastPlayed,l.latest().lastPlayed));
        return result;
    }
}
