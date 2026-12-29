package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import static cn.aikanduanju.tv.Library.*;

// The server groups seasons across sources. Local display keys and titles are not server IDs.
final class LocalPins {
    static String groupId(JSONObject item){
        Object value=item.opt("groupId");
        return value instanceof String?(String)value:"";
    }
    static long time(JSONObject item){
        Object value=item.opt("pinnedAt");
        if(!(value instanceof Integer||value instanceof Long))return 0;
        long at=((Number)value).longValue();
        return at>0&&at<=9007199254740991L?at:0;
    }
    static void apply(List<Show> all,Season target,long at){
        for(Show show:all)for(Season part:show.seasons){
            if(!part.online&&part.groupId.equals(target.groupId)&&
                    (!target.groupId.isEmpty()||part.key().equals(target.key())))part.pinnedAt=at;
        }
    }
    static void readSeason(List<Show> all,Season target,JSONObject item){
        if(target.online||!target.source.equals(item.optString("source"))||!target.id.equals(item.optString("seriesId"))
                ||!target.groupId.equals(groupId(item)))return;
        apply(all,target,time(item));
    }

    // Re-read only the projection for already loaded seasons. A missing timestamp clears a previous pin.
    static boolean refresh(List<Show> all,JSONArray rows){
        Map<String,JSONObject> index=new HashMap<>();
        for(int i=0;i<rows.length();i++){
            JSONObject item=rows.optJSONObject(i);
            if(Library.visible(item))index.put(item.optString("source")+"\n"+item.optString("seriesId"),item);
        }
        boolean changed=false;
        for(Show show:all)for(Season s:show.seasons){
            if(s.online||s.mature)continue;
            JSONObject item=index.get(s.key());
            if(item==null||!s.groupId.equals(groupId(item)))continue;
            long at=time(item);
            if(s.pinnedAt!=at){s.pinnedAt=at;changed=true;}
        }
        return changed;
    }
}
