package cn.aikanduanju.tv;

import java.io.*;
import java.util.*;
import org.json.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.SearchSession.*;

public class SearchSessionTest {
    private Directory access(boolean local,boolean favorites)throws Exception{
        JSONArray providers=new JSONArray();
        for(String id:Arrays.asList("red","blue","unused","__all","hidden"))
            providers.put(new JSONObject().put("id",id).put("name",id).put("hidden",id.equals("hidden")));
        return new Directory(new JSONObject()
            .put("user",new JSONObject().put("username","成员").put("id",-1))
            .put("permissions",new JSONObject().put("platforms",providers)
                .put("local",local).put("favorites",favorites)),false);
    }
    @Test public void globalScopeIsLocalFirstAndProviderSelectionIsExplicit()throws Exception{
        Directory d=access(true,true);
        SearchSession search=new SearchSession(d,"",true);
        assertEquals(Arrays.asList(LOCAL,FAVORITES,CHOOSE,HISTORY),search.tabs());
        assertEquals(Arrays.asList(LOCAL,FAVORITES,"red","blue","unused",HISTORY),search.choices());
        for(String id:Arrays.asList(LOCAL,FAVORITES,HISTORY)){
            assertTrue(search.select(id));
            if(id.equals(LOCAL))search.submit(" 3D ");
            assertEquals("3D",search.term());
            assertNull(search.begin(1,false,false));
        }
        for(String id:Arrays.asList("__all","hidden","unknown",CHOOSE))assertFalse(search.select(id));
        assertTrue(search.select("red"));
        Request red=search.begin(1,false,false);
        assertEquals("3D",red.term);assertEquals("red",red.source);
        assertTrue(search.select("blue"));
        Request blue=search.begin(1,false,false);
        assertEquals("3D",blue.term);assertEquals("blue",blue.source);
        assertFalse(search.accept(red,null));assertFalse(search.fail(red));
        assertTrue(search.current(blue));
        search.submit("");
        assertFalse(search.accept(blue,null));assertNull(search.begin(1,false,false));
        assertEquals("red",new SearchSession(d,"red",false).scope());
        assertEquals(LOCAL,new SearchSession(d,"red",true).scope());
    }
    @Test public void onlineOnlyFavoritesAndHistoryUseTheSameInitialsWithoutLocalAccess()throws Exception{
        Directory d=access(false,true);
        SearchSession search=new SearchSession(d,"",true);
        assertEquals(Arrays.asList(FAVORITES,CHOOSE,HISTORY),search.tabs());
        assertFalse(search.select(LOCAL));assertEquals(FAVORITES,search.scope());
        List<Library.Show> authorized=d.shows("red",new JSONArray()
            .put(new JSONObject().put("id","1").put("title","山海 3D"))
            .put(new JSONObject().put("id","2").put("title","山海 3D").put("adult",true))
            .put(new JSONObject().put("id","3").put("title","山海 3D").put("source","hidden")));
        assertEquals(1,authorized.size());
        try(InputStream input=new FileInputStream("src/main/assets/"+LocalTitleSearch.ASSET)){
            LocalTitleSearch titles=LocalTitleSearch.read(input);
            for(String term:Arrays.asList("山海","SH3D","３ｄ","3")){
                assertTrue(titles.contains(authorized,term));
                assertSame(authorized.get(0),titles.find(authorized,term).get(0));
                assertFalse(titles.contains(Collections.emptyList(),term));
            }
        }
        SearchSession choice=new SearchSession(access(false,false),"",true);
        assertEquals(CHOOSE,choice.scope());
        choice.submit("3D");
        assertNull(choice.begin(1,false,false));
    }
    @Test public void historiesAreIndependentAndInvalidTermsNeverSurface()throws Exception{
        JSONObject book=new JSONObject();
        RecentChoices stored=new RecentChoices(book,"site",access(true,true),"member",()->{});
        for(String id:Arrays.asList(LOCAL,FAVORITES,HISTORY,"red","blue")){
            for(int i=0;i<7;i++)stored.searched(id,"词"+i);
            stored.searched(id,"中\t断");
            assertEquals(Arrays.asList("词6","词5","词4","词3","词2","词1"),stored.searches(id));
        }
        stored.clearSearches(FAVORITES);
        assertTrue(stored.searches(FAVORITES).isEmpty());
        assertEquals(6,stored.searches(HISTORY).size());
        stored.searched(FAVORITES,"山海");
        RecentChoices online=new RecentChoices(book,"site",access(false,true),"member",()->{});
        assertEquals(Collections.singletonList("山海"),online.searches(FAVORITES));
        assertTrue(online.searches(LOCAL).isEmpty());
        assertEquals(6,online.searches("blue").size());
        for(RecentChoices other:Arrays.asList(
            new RecentChoices(book,"site",access(true,false),"member",()->{}),
            new RecentChoices(book,"site",access(true,true),"different",()->{})))
            assertTrue(other.searches(FAVORITES).isEmpty());
        assertTrue(stored.searches("__all").isEmpty());
        assertTrue(stored.searches(CHOOSE).isEmpty());
    }
    private String reply(int start,int count,boolean extra)throws Exception{
        JSONArray rows=new JSONArray();
        for(int i=start;i<start+count;i++)
            rows.put(new JSONObject().put("id","id"+i).put("title","第 "+i+" 部"));
        return new JSONObject().put("items",rows).put("hasMore",true).put("continueExtra",extra).toString();
    }
    private void query(MockWebServer server,Station station,Directory d,SearchSession search,int n,
                       int count,boolean extra,boolean next)throws Exception{
        Request task=search.begin(n,false,false);
        assertEquals(extra,task.extra);
        server.enqueue(new MockResponse().setBody(reply(n*100,count,next)));
        assertTrue(search.accept(task,d.page(station,task.source,task.term,n,task.extra)));
        RecordedRequest req=server.takeRequest();
        assertEquals("/api/tv/search",req.getRequestUrl().encodedPath());
        assertEquals(task.source,req.getRequestUrl().queryParameter("source"));
        assertEquals("3D",req.getRequestUrl().queryParameter("q"));
        assertEquals(extra?"1":null,req.getRequestUrl().queryParameter("extra"));
    }
    @Test public void heldDirectionCannotOverwriteAPendingPageOrLoseItsOrigin()throws Exception{
        Directory d=access(true,true);
        SearchSession search=new SearchSession(d,"red",false);
        search.submit("3D");
        try(MockWebServer server=new MockWebServer()){
            server.start();
            Station station=new Station(server.url("/").toString(),"","sample",true).browse(2000);
            query(server,station,d,search,1,6,false,true);
            query(server,station,d,search,2,8,true,false);
            Page page=search.page();page.index=7;
            Request turn=search.begin(3,false,true);
            for(int i=0;i<11;i++)assertNull(search.begin(3,false,true));
            assertTrue(search.current(turn));
            search.cancel();
            assertFalse(search.accept(turn,null));
            assertEquals(7,page.index);assertEquals(2,page.number);
            query(server,station,d,search,3,10,false,false);
            query(server,station,d,search,2,8,true,false);
            assertEquals(7,page.index);
        }
    }
    @Test public void windowAndServerPageKeepSeparateBookmarksAndContinueFlags()throws Exception{
        Directory d=access(true,true);
        SearchSession search=new SearchSession(d,"red",false);
        search.submit("3D");
        try(MockWebServer server=new MockWebServer()){
            server.start();
            Station station=new Station(server.url("/").toString(),"","sample",true).browse(2000);
            query(server,station,d,search,1,6,false,true);
            query(server,station,d,search,2,15,true,false);
            Page page=search.page();page.index=11;
            page.index=page.screen(1,6);assertEquals(14,page.index);
            page.index=page.screen(-1,6);assertEquals(11,page.index);
            query(server,station,d,search,1,6,false,true);
            assertEquals(0,page.index);
            query(server,station,d,search,2,15,true,false);
            assertEquals(11,page.index);
            query(server,station,d,search,3,2,false,false);
            query(server,station,d,search,2,15,true,false);
            assertEquals(11,page.index);
            assertTrue(search.select("blue"));
            assertTrue(search.fail(search.begin(1,false,false)));
            assertNotNull(search.page().failed);
            assertTrue(search.select("red"));
            assertSame(page,search.page());assertNull(page.failed);
            assertEquals(11,page.index);
            assertTrue(search.select("blue"));
            query(server,station,d,search,1,4,false,false);
            query(server,station,d,search,2,5,false,false);
            assertEquals(8,server.getRequestCount());
            assertThrows(IOException.class,()->station.json("/api/offline"));
            assertEquals(8,server.getRequestCount());
        }
    }
}
