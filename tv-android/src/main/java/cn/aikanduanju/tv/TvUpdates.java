package cn.aikanduanju.tv;

import org.json.*;
import java.util.*;
import java.io.IOException;
import static cn.aikanduanju.tv.Library.*;

// The service owns comparisons and day boundaries. An absent event never implies zero new episodes.
final class TvUpdates {
    private static final String ADMISSION="首次入库";
    // Count the complete day, including items outside the current viewport.
    static boolean admission(Show show){return ADMISSION.equals(show.eventLabel);}
    static int admissions(List<Show> items){
        int n=0;
        for(Show show:items)if(admission(show))n++;
        return n;
    }
    final List<Show> dates=new ArrayList<>(),personal=new ArrayList<>();
    final Map<String,Show> unseen=new HashMap<>();
    private final Set<String> events=new HashSet<>(),watching=new HashSet<>();

    static TvUpdates read(Directory policy,Station read)throws Exception{
        TvUpdates result=new TvUpdates();
        if(!policy.updates||!read.television)return result;
        Set<String> visited=new HashSet<>();
        String cursor="";
        do{
            okhttp3.HttpUrl.Builder req=read.origin.newBuilder().addQueryParameter("limit","100");
            if(!cursor.isEmpty())req.addQueryParameter("cursor",cursor);
            JSONObject page=read.json("/api/tv/updates?"+req.build().encodedQuery());
            result.add(policy,page.getJSONArray("items"));
            if(!page.optBoolean("hasMore"))break;
            cursor=page.optString("nextCursor","");
            if(cursor.isEmpty()||!visited.add(cursor))throw new IOException("更新列表已变化");
            if(Thread.currentThread().isInterrupted())throw new InterruptedException();
        }while(true);
        return result;
    }

    static String label(JSONObject e){
        int n=e.optInt("count"),number=e.optInt("number"),season=Season.seasonOf(e);
        switch(e.optString("kind")){
            case "added":return n>0?"新增 "+n+" 集":"";
            case "season":return season>0?"第 "+season+" 季上线":"";
            case "gap":return number>0?"第 "+number+" 集可看":"";
            case "library":return ADMISSION;
            case "complete":return n>0?"全 "+n+" 集":"";
            default:return "";
        }
    }
    void add(Directory policy,JSONArray rows)throws JSONException{
        for(int i=0;i<rows.length();i++){
            JSONObject row=rows.optJSONObject(i);
            if(row==null||!policy.allowed(row)||Library.rated(row))continue;
            String id=row.optString("eventId",""),date=row.optString("date",""),source=row.optString("source");
            String text=label(row);
            if(id.isEmpty()||text.isEmpty()||row.optLong("at")<=0||!date.matches("\\d{4}-\\d{2}-\\d{2}")
                    ||!policy.online(source)||!events.add(id))continue;
            // "kind" on an event describes the change, never the genre printed on a card.
            JSONObject card=new JSONObject(row.toString());
            card.remove("kind");
            List<Show> found=policy.shows(source,new JSONArray().put(card));
            if(found.isEmpty())continue;
            Season s=found.get(0).latest();
            Show change=new Show("event:"+id,s.title);
            change.seasons.add(s);
            change.eventLabel=text;change.eventDate=date;change.eventAt=row.optLong("at");
            change.eventEpisode=row.optString("episodeId","");
            dates.add(change);
            if(!Boolean.TRUE.equals(row.opt("personal")))continue;
            if(row.optBoolean("watching"))watching.add(s.key());
            Show earlier=unseen.get(s.key());
            if(earlier==null||earlier.eventAt<change.eventAt)unseen.put(s.key(),change);
        }
        Collections.sort(dates,(a,b)->Long.compare(b.eventAt,a.eventAt));
        personal.clear();
        for(Show item:dates)if(unseen.get(item.latest().key())==item)personal.add(item);
        Collections.sort(personal,(a,b)->Boolean.compare(watching.contains(b.latest().key()),watching.contains(a.latest().key())));
    }
    // Admission events may have only a platform cover request, even when the
    // authorized shelf already supplies an exact poster. Keep the event's
    // own episode, date and identity when borrowing artwork.
    void attachArtwork(Directory policy,Map<String,Season> shelf){
        for(Show change:dates){
            Season target=change.latest();
            if(target.mature||!policy.online(target.source)||!policy.local(target.source))continue;
            Season stored=shelf.get(target.key());
            if(!target.sameSeason(stored)||stored.online||stored.ready<1)continue;
            if(!stored.poster.isEmpty()&&!stored.poster.equals(target.poster)){
                change.eventCover=target.poster;
                target.poster=stored.poster;
            }
            if(!stored.wide.isEmpty())target.wide=stored.wide;
        }
    }
    static java.text.SimpleDateFormat siteDay(){
        java.text.SimpleDateFormat day=new java.text.SimpleDateFormat("yyyy-MM-dd",Locale.CHINA);
        day.setTimeZone(TimeZone.getTimeZone("GMT+08:00"));
        return day;
    }
    List<Show> dated(List<Show> local){
        ArrayList<Show> items=new ArrayList<>(dates);
        Set<String> included=new HashSet<>();
        for(Show event:dates)included.add(event.latest().key()+"\n"+event.eventDate);
        java.text.SimpleDateFormat day=siteDay();
        for(Show show:local){
            Season s=show.updatedSeason();
            if(s.updated>0&&!included.contains(s.key()+"\n"+day.format(new Date(s.updated))))items.add(show);
        }
        Collections.sort(items,(a,b)->Long.compare(b.eventAt>0?b.eventAt:b.latestUpdate(),a.eventAt>0?a.eventAt:a.latestUpdate()));
        return items;
    }
}
