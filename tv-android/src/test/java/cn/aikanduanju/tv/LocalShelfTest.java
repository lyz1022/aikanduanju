package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class LocalShelfTest {
    private Library.Season season(String id,String name,int n,boolean mature)throws Exception{
        return new Library.Season(new JSONObject().put("source","p").put("seriesId",id)
            .put("title",name).put("season",n).put("kind",mature?"漫剧":"短剧")
            .put("tags",new JSONArray().put(name).put(name)).put("desc",name+"简介")
            .put("adult",mature).put("downloadedAt",n*100L).put("bytes",n*4096L)
            .put("total",n).put("ready",n));
    }

    @Test public void mixedSeasonProjectionDoesNotMutateOrExposeRestrictedFields()throws Exception{
        Library.Show all=new Library.Show("a","受限标题"),hidden=new Library.Show("b","受限剧");
        Library.Season regular=season("s1","已公开",1,false),rated=season("s2","受限",2,true);
        rated.lastPlayed=90;
        all.seasons.add(rated);all.seasons.add(regular);hidden.seasons.add(rated);
        List<Library.Show> source=Arrays.asList(all,hidden);
        List<Library.Show> safe=Library.visibleShows(source,false);
        assertEquals(1,safe.size());
        assertEquals("已公开",safe.get(0).title);
        assertSame(regular,safe.get(0).latest());
        assertEquals(1,safe.get(0).count());
        assertEquals(100,safe.get(0).latestUpdate());
        assertEquals(2,all.seasons.size());
        assertEquals(2,Library.visibleShows(source,true).size());
        LocalCatalog catalog=new LocalCatalog();
        catalog.update(source,true);
        assertTrue(catalog.tags.contains("受限"));
        catalog.tag="受限";catalog.kind="漫剧";catalog.applied[1]="未看";
        catalog.update(source,false);
        assertEquals("",catalog.tag);
        assertEquals("",catalog.kind);
        assertEquals("未看",catalog.applied[1]);
        assertEquals(Collections.singletonList("已公开"),catalog.tags);
        assertEquals(Collections.singletonList("短剧"),catalog.kinds);
        assertEquals(4096,LocalCatalog.bytes(catalog.results.get(0)));
        assertEquals(1,LocalCatalog.ready(catalog.results.get(0)));
        assertEquals("已公开简介",regular.description);
    }

    @Test public void memberCountMatchesTheVisibleContinueList()throws Exception{
        Library.Show mixed=new Library.Show("mix","不应作为展示名");
        Library.Season watched=season("s1","公开剧",1,false),hidden=season("s2","受限剧",2,true);
        watched.lastPlayed=50;hidden.lastPlayed=100;
        mixed.seasons.add(watched);mixed.seasons.add(hidden);
        Library.Show other=new Library.Show("other","线上剧");
        Library.Season online=season("online","线上剧",1,false);
        online.lastPlayed=80;other.seasons.add(online);
        Library.Show restricted=new Library.Show("private","受限剧");
        restricted.seasons.add(hidden);
        Library.Show unseen=new Library.Show("new","未看");
        unseen.seasons.add(season("new","未看",1,false));
        List<Library.Show> rows=Library.history(Arrays.asList(mixed,unseen),Arrays.asList(other,restricted,mixed));
        assertEquals(2,rows.size());
        assertSame(other,rows.get(0));
        assertEquals("公开剧",rows.get(1).title);
        assertSame(watched,rows.get(1).latest());
        assertEquals(2,mixed.seasons.size());
        watched.lastPlayed=0;
        assertTrue(Library.history(Arrays.asList(mixed,unseen),Collections.singletonList(restricted)).isEmpty());
    }

    @Test public void requireDirectFileFactsAndAuthorizedArt()throws Exception{
        JSONObject row=new JSONObject().put("source","s").put("seriesId","1").put("total",18)
            .put("ready",12).put("wide","https://other.example/asset.jpg").put("isAdult",true);
        Library.Season season=new Library.Season(row);
        assertTrue(season.mature);
        assertEquals("",season.wide);
        assertFalse(season.completeLocal);assertFalse(season.waiting);assertEquals(0,season.gaps);
        row.put("wide","/api/offline/poster/abc?v=42").put("triage",new JSONObject().put("kind","wait"));
        assertEquals("/api/offline/poster/abc?v=42",new Library.Season(row).wide);
        assertTrue(new Library.Season(row).waiting);
        row.put("gaps",2);
        assertEquals(2,new Library.Season(row).gaps);
        row.put("wide","/api/tv/asset/../private");
        assertEquals("",new Library.Season(row,true).wide);
    }

    @Test public void sortAndIntersectOnlyExactVisibleLabels()throws Exception{
        Library.Show a=new Library.Show("a","雾"),b=new Library.Show("b","雪");
        a.seasons.add(season("1","古装",1,false));
        b.seasons.add(season("2","古装奇幻",2,false));
        a.latest().lastPlayed=10;
        LocalCatalog catalog=new LocalCatalog();
        List<Library.Show> shows=Arrays.asList(a,b);
        catalog.update(shows,false);
        assertEquals(a,catalog.results.get(0));
        catalog.order=LocalCatalog.DOWNLOAD;
        catalog.update(shows,false);
        assertEquals(b,catalog.results.get(0));
        catalog.tag="古装";catalog.applied[0]="p";catalog.applied[1]="看过";catalog.applied[2]=LocalCatalog.DONE;
        catalog.update(shows,false);
        assertEquals("",catalog.applied[0]);
        assertEquals(Collections.singletonList(a),catalog.results);
        catalog.applied[1]="未看";
        catalog.update(shows,false);
        assertTrue(catalog.results.isEmpty());
    }

    @Test public void aSourceFilterIsUsefulOnlyWhenTwoSourcesAreVisible()throws Exception{
        Library.Show a=new Library.Show("a","一"),b=new Library.Show("b","二");
        a.seasons.add(season("1","一",1,false));
        b.seasons.add(new Library.Season(new JSONObject().put("source","q").put("seriesId","2")
            .put("ready",1).put("adult",true)));
        LocalCatalog catalog=new LocalCatalog();
        catalog.applied[0]="q";
        catalog.update(Arrays.asList(a,b),true);
        assertEquals("q",catalog.applied[0]);
        assertEquals(Collections.singletonList(b),catalog.results);
        catalog.update(Arrays.asList(a,b),false);
        assertEquals("",catalog.applied[0]);
        assertEquals(Collections.singletonList(a),catalog.results);
    }

    @Test public void localDownloadLabelsRespectCalendarDaysRegardlessOfDeviceLanguage(){
        Calendar day=Calendar.getInstance();
        day.set(2026,Calendar.JANUARY,1,0,1,0);
        long now=day.getTimeInMillis();
        assertEquals("今天",LocalCatalog.dateLabel(now,now));
        day.add(Calendar.MINUTE,-2);
        assertEquals("昨天",LocalCatalog.dateLabel(day.getTimeInMillis(),now));
        day.add(Calendar.DAY_OF_YEAR,-1);
        assertEquals("前天",LocalCatalog.dateLabel(day.getTimeInMillis(),now));
        day.add(Calendar.DAY_OF_YEAR,-1);
        assertEquals("25-12-29",LocalCatalog.dateLabel(day.getTimeInMillis(),now));
    }
}
