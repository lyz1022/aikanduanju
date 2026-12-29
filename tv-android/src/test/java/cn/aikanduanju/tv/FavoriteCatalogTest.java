package cn.aikanduanju.tv;

import static org.junit.Assert.*;
import java.io.IOException;
import java.util.*;
import okhttp3.mockwebserver.*;
import org.json.*;
import org.junit.Test;

public class FavoriteCatalogTest {
    private final DirectoryTest data=new DirectoryTest();
    private Directory account(boolean sync)throws Exception{
        JSONObject me=data.policy();
        me.getJSONObject("permissions").put("favorites",true).put("sync",sync)
            .getJSONArray("platforms").put(new JSONObject().put("id","blue").put("name","河马"));
        return new Directory(me,false);
    }
    private Library.Season local(String source,int ready,boolean restricted)throws Exception{
        return new Library.Season(new JSONObject().put("source",source).put("seriesId","101")
            .put("title","可信 101").put("ready",ready).put("adult",restricted));
    }
    @Test public void clientRequiresTheExplicitMemberCapability()throws Exception{
        Directory old=new Directory(data.policy(),false),sync=account(true),independent=account(false);
        Library.Season red=local("red",5,false);
        assertFalse(old.favorites);
        assertTrue(sync.favorites&&independent.favorites);
        assertTrue(FavoriteCatalog.supported(sync,red));
        assertTrue(FavoriteCatalog.supported(independent,red));
        assertFalse(FavoriteCatalog.supported(sync,local("other",1,false)));
        assertFalse(FavoriteCatalog.supported(sync,local("red",1,true)));
        JSONObject next=data.policy();
        next.getJSONObject("permissions").put("favorites",true);
        assertFalse(new Directory(next,false).sameAs(old));
        assertFalse(sync.sameAs(independent));
    }
    @Test public void twoPlatformsCanShareAnIdButNeverBorrowALocalCopy()throws Exception{
        Directory d=account(true);
        JSONObject card=data.item("red","101",false);
        JSONArray rows=new JSONArray().put(card).put(card).put(data.item("blue","101",false))
            .put(data.item("red","99",true)).put(data.item("other","101",false))
            .put(data.item("red","100",false).put("hidden",true));
        try(MockWebServer web=new MockWebServer()){
            web.enqueue(new MockResponse().setBody(new JSONObject().put("items",rows).toString()));
            Station station=new Station(web.url("/").toString(),"","tv-test",true);
            List<Library.Show> view=FavoriteCatalog.read(station,d);
            RecordedRequest req=web.takeRequest();
            assertEquals("/api/tv/favorites?adult=0",req.getPath());
            assertEquals("tv-test",req.getHeader("X-Auth-Token"));
            assertNull(req.getHeader("Authorization"));
            assertEquals(2,view.size());
            Library.Season red=view.get(0).latest(),blue=view.get(1).latest(),copy=local("red",4,false);
            assertEquals("red",red.source);
            assertEquals("blue",blue.source);
            assertEquals(1,FavoriteCatalog.restore(view,blue.key(),0));
            assertEquals(0,FavoriteCatalog.restore(view.subList(0,1),blue.key(),1));
            assertEquals(-1,FavoriteCatalog.restore(Collections.emptyList(),blue.key(),0));
            Map<String,Library.Season> shelf=new HashMap<>();
            shelf.put(red.key(),copy);
            assertSame(copy,FavoriteCatalog.local(d,shelf,red));
            assertNull(FavoriteCatalog.local(d,shelf,blue));
            for(Library.Season invalid:Arrays.asList(local("red",0,false),local("red",1,true),local("other",3,false))){
                shelf.put(red.key(),invalid);
                assertNull(FavoriteCatalog.local(d,shelf,red));
            }
        }
    }
    @Test public void writesOnlyCarryTheOriginalIdentityAndCheckTheResponse()throws Exception{
        Directory d=account(false);
        Library.Season item=local("red",9,false);
        try(MockWebServer web=new MockWebServer()){
            Station station=new Station(web.url("/").toString(),"","tv-test",true);
            for(boolean value:new boolean[]{true,false}){
                web.enqueue(new MockResponse().setBody("{\"ok\":true,\"favorite\":"+value+"}"));
                FavoriteCatalog.write(station,d,item,value);
                RecordedRequest req=web.takeRequest();
                assertEquals("POST",req.getMethod());
                assertEquals("/api/tv/favorites",req.getPath());
                JSONObject body=new JSONObject(req.getBody().readUtf8());
                assertEquals(3,body.length());
                assertEquals("red",body.getString("source"));
                assertEquals("101",body.getString("id"));
                assertEquals(value,body.getBoolean("favorite"));
            }
            web.enqueue(new MockResponse().setBody("{\"ok\":true,\"favorite\":false}"));
            assertThrows(IOException.class,()->FavoriteCatalog.write(station,d,item,true));
            Station webLogin=new Station(web.url("/").toString(),"","test");
            assertThrows(Station.Denied.class,()->FavoriteCatalog.read(webLogin,d));
            assertThrows(Station.Denied.class,()->FavoriteCatalog.write(station,d,local("other",1,false),true));
            assertEquals(3,web.getRequestCount());
        }
    }
    @Test public void favoriteMetadataOnlyUsesSeasonAndKnownTotals()throws Exception{
        Library.Season online=account(true).shows("red",new JSONArray().put(data.item("red","101",false)))
            .get(0).latest();
        Library.Season partial=local("red",1,false);
        assertEquals("共 200 集",FavoriteCatalog.metadata(online,null));
        assertEquals("共 200 集",FavoriteCatalog.metadata(online,partial));
        online.total=0;
        assertEquals("",FavoriteCatalog.metadata(online,partial));
        Library.Season downloaded=new Library.Season(new JSONObject().put("source","red")
            .put("seriesId","101").put("total",1).put("ready",1));
        assertTrue(downloaded.completeLocal);
        assertEquals("",FavoriteCatalog.metadata(online,downloaded));
        partial.number=16;
        assertEquals("第 16 季",FavoriteCatalog.metadata(online,partial));
        online.total=210;
        assertEquals("第 16 季   ·   共 210 集",FavoriteCatalog.metadata(online,partial));
    }
    @Test public void unavailableCatalogCanRecheckLocalButAccessAndIdentityErrorsCannot(){
        assertTrue(FavoriteCatalog.catalogUnavailable(new Directory.Missing()));
        assertTrue(FavoriteCatalog.catalogUnavailable(new Station.Unavailable()));
        assertTrue(FavoriteCatalog.catalogUnavailable(new java.net.SocketTimeoutException()));
        assertFalse(FavoriteCatalog.catalogUnavailable(new Station.Denied(401)));
        assertFalse(FavoriteCatalog.catalogUnavailable(new Station.Denied(403)));
        assertFalse(FavoriteCatalog.catalogUnavailable(new IOException("identity")));
        assertFalse(FavoriteCatalog.catalogUnavailable(new Station.Limit("limit")));
    }
    @Test public void permissionDeniedOnOneShowIsNotSessionExpiry()throws Exception{
        try(MockWebServer web=new MockWebServer()){
            Station station=new Station(web.url("/").toString(),"","tv-test",true);
            for(int code:new int[]{403,401}){
                web.enqueue(new MockResponse().setResponseCode(code).setBody("{}"));
                Station.Denied denied=assertThrows(Station.Denied.class,
                    ()->FavoriteCatalog.write(station,account(true),local("red",3,false),true));
                assertEquals(code,denied.code);
            }
        }
    }
}
