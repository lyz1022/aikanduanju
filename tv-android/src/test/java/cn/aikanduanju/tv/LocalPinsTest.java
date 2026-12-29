package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.Library.*;

public class LocalPinsTest {
    private JSONObject item(String id,String group,long pinnedAt)throws JSONException{
        return new JSONObject().put("source","p").put("seriesId",id).put("groupId",group)
            .put("title","同名剧").put("ready",1).put("total",1).put("pinnedAt",pinnedAt);
    }

    @Test public void pinsApplyToLocalWatchSortOnlyAndNeverCreateHistory()throws Exception{
        List<Show> all=Library.group(new JSONArray().put(item("seen","a",0).put("ready",5).put("bytes",90)
            .put("downloadedAt",500)).put(item("old","b",30).put("title","A"))
            .put(item("new","c",55).put("title","Z").put("tags",new JSONArray().put("热血"))));
        Show seen=all.get(0),old=all.get(1),latest=all.get(2);
        seen.latest().lastPlayed=300;old.latest().lastPlayed=100;
        LocalCatalog list=new LocalCatalog();
        list.update(all,false);
        assertEquals(Arrays.asList(latest,old,seen),list.results);
        assertEquals(Arrays.asList(seen,old),Library.history(all,Collections.emptyList()));
        assertEquals(Arrays.asList(seen,old,latest),all);
        list.tag="热血";list.update(all,false);
        assertEquals(Collections.singletonList(latest),list.results);
        list.tag="";
        for(String order:new String[]{LocalCatalog.COUNT,LocalCatalog.SPACE,LocalCatalog.DOWNLOAD}){
            list.order=order;list.update(all,false);
            assertSame(seen,list.results.get(0));
        }
        list.order=LocalCatalog.TITLE;list.update(all,false);
        assertTrue(list.results.indexOf(old)<list.results.indexOf(latest));
        list.order=LocalCatalog.WATCH;
        LocalPins.apply(all,latest.latest(),0);
        list.update(all,false);
        assertEquals(Arrays.asList(old,seen,latest),list.results);
        assertEquals(0,latest.latest().lastPlayed);
    }

    @Test public void groupedSeasonsUseTheExactServerGroupAndUngroupedUseIdentity()throws Exception{
        List<Show> all=Library.group(new JSONArray().put(item("one","g",0)).put(item("two","g",0))
            .put(item("three","g",0).put("source","q")).put(item("one","",0).put("source","other"))
            .put(item("four","",0)));
        Season first=all.get(0).latest();
        LocalPins.apply(all,first,81);
        assertEquals(81,all.get(0).seasons.get(1).pinnedAt);
        assertEquals(81,all.get(1).pinnedAt());
        assertEquals(0,all.get(2).pinnedAt());
        LocalPins.apply(all,all.get(2).latest(),42);
        assertEquals(0,all.get(3).pinnedAt());
        LocalPins.readSeason(all,first,item("one","other",5));
        assertEquals(81,first.pinnedAt);
        JSONObject unpinned=item("one","g",42);
        unpinned.remove("pinnedAt");
        LocalPins.readSeason(all,first,unpinned);
        assertEquals(0,all.get(1).pinnedAt());
        assertEquals(42,all.get(2).pinnedAt());
        assertEquals(0,new Season(item("online","g",77),true).pinnedAt);
        assertEquals(0,new Season(item("one","g",42).put("pinnedAt","80")).pinnedAt);
        assertEquals(0,new Season(item("one","g",-1)).pinnedAt);
    }

    @Test public void reloadHonorsServerIdentityVisibilityAndCancellations()throws Exception{
        JSONObject pinned=item("first","g",53),plain=item("second","h",0);
        List<Show> all=Library.group(new JSONArray().put(pinned).put(plain));
        assertFalse(LocalPins.refresh(all,new JSONArray().put(item("first","stale",18))
            .put(item("second","h",62).put("adult",true))));
        assertEquals(53,all.get(0).pinnedAt());
        assertEquals(0,all.get(1).pinnedAt());
        pinned.remove("pinnedAt");plain.put("pinnedAt",1798123456789L);
        JSONArray rows=new JSONArray().put(plain).put(pinned);
        assertTrue(LocalPins.refresh(all,rows));
        assertEquals(0,all.get(0).pinnedAt());
        assertEquals(1798123456789L,all.get(1).pinnedAt());
        assertFalse(LocalPins.refresh(all,rows));
        JSONObject permissions=new JSONObject().put("local",true).put("sync",false)
            .put("platforms",new JSONArray().put(new JSONObject().put("id","p").put("name","本地来源")));
        JSONObject identity=new JSONObject().put("permissions",permissions);
        assertEquals(0,Library.group(rows,new Directory(identity,false)).get(0).pinnedAt());
        permissions.put("sync",true);
        assertEquals(1798123456789L,Library.group(rows,new Directory(identity,false)).get(0).pinnedAt());
    }
}
