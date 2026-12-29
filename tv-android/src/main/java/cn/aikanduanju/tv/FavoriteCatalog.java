package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import org.json.*;

// The server selects the collection from the authenticated TV member on each call.
// A season is identified by its source and original series ID, never by title or group.
final class FavoriteCatalog {
    private static final String PATH="/api/tv/favorites";
    static final String[] SCOPES={"全部","正在看","未观看","已看完","有更新"};
    static int scope(Library.Season s){
        if("completed".equals(s.watchState))return 3;
        if("watching".equals(s.watchState))return 1;
        if("unwatched".equals(s.watchState))return 2;
        if(!s.watchState.isEmpty())return -1;
        // A single completed episode is insufficient evidence for the whole season.
        return s.resumable()?1:-1;
    }
    static List<Library.Show> filter(List<Library.Show> input,int index,boolean updates){
        List<Library.Show> out=new ArrayList<>();
        for(Library.Show item:input){
            Library.Season s=item.latest();
            if(index==0||index==4&&updates&&s.hasUpdate||index==scope(s))out.add(item);
        }
        return out;
    }
    static boolean supported(Directory account,Library.Season season){
        return account.favorites&&!season.mature&&account.online(season.source)
            &&season.source.length()<=64&&!season.id.isEmpty()&&season.id.length()<=128;
    }
    static List<Library.Show> read(Station station,Directory account)throws IOException,JSONException{
        if(!station.television||!account.favorites)throw new Station.Denied();
        JSONArray rows=station.json(PATH+"?adult=0").getJSONArray("items");
        List<Library.Show> items=new ArrayList<>();
        Set<String> seen=new HashSet<>();
        for(int i=0;i<rows.length();i++){
            JSONObject row=rows.optJSONObject(i);
            if(row==null||!(row.opt("id") instanceof String)||!(row.opt("title") instanceof String))continue;
            List<Library.Show> valid=account.shows(row.optString("source"),new JSONArray().put(row));
            if(valid.isEmpty())continue;
            Library.Show show=valid.get(0);
            if(supported(account,show.latest())&&seen.add(show.key))items.add(show);
        }
        return items;
    }
    static void write(Station station,Directory account,Library.Season season,boolean value)throws IOException,JSONException{
        if(!station.television||!supported(account,season))throw new Station.Denied();
        JSONObject result=station.call("POST",PATH,new JSONObject()
            .put("source",season.source).put("id",season.id).put("favorite",value));
        if(!Boolean.TRUE.equals(result.opt("ok"))||!Boolean.valueOf(value).equals(result.opt("favorite")))
            throw new IOException("收藏状态未确认");
    }
    static Library.Season local(Directory account,Map<String,Library.Season> shelf,Library.Season target){
        Library.Season s=shelf.get(target.key());
        return account.local(target.source)&&s!=null&&!s.online&&!s.mature&&s.ready>0
            &&s.key().equals(target.key())?s:null;
    }
    static String metadata(Library.Season target,Library.Season local){
        int number=target.number>1||local==null?target.number:local.number;
        // A complete local task can still cover only a subset of the season.
        int total=target.total;
        String season=number>1?"第 "+number+" 季":"";
        if(total==0)return season;
        return season+(season.isEmpty()?"":"   ·   ")+"共 "+total+" 集";
    }
    static boolean catalogUnavailable(Exception failure){
        return failure instanceof Station.Unavailable||failure instanceof Directory.Missing
            ||failure instanceof java.net.SocketTimeoutException;
    }
    static int restore(List<Library.Show> items,String selected,int previous){
        for(int i=0;i<items.size();i++)if(items.get(i).key.equals(selected))return i;
        return Remote.move(previous,0,items.size());
    }
}
