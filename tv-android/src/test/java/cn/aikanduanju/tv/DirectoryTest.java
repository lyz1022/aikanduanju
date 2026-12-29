package cn.aikanduanju.tv;

import static org.junit.Assert.*;
import java.util.*;
import java.io.IOException;
import org.json.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;

public class DirectoryTest {
    JSONObject policy()throws Exception{
        JSONArray sources=new JSONArray()
            .put(new JSONObject().put("id","red").put("name","红果"))
            .put(new JSONObject().put("id","gold").put("adult",true).put("name","受限"));
        return new JSONObject()
            .put("user",new JSONObject().put("username","tv").put("id",-10))
            .put("permissions",new JSONObject().put("platforms",sources).put("adult",true).put("sync",true)
                .put("local",true).put("localSources",new JSONArray().put("red")));
    }
    JSONObject item(String source,String id,boolean restricted)throws Exception{
        return new JSONObject().put("source",source).put("id",id).put("title","可信 "+id)
            .put("cover","/api/tv/asset/red-456.jpg").put("adult",restricted).put("totalEpisodes",200);
    }
    JSONObject episode(int n,boolean ready)throws Exception{
        return new JSONObject().put("id","e"+n).put("number",n).put("available",ready);
    }
    @Test public void visibilityRequiresBothCurrentGrantAndExplicitConsent()throws Exception{
        Directory profile=new Directory(policy(),false);
        assertEquals("tv",profile.name);
        assertTrue(profile.sync);
        assertFalse(profile.adult);
        assertTrue(profile.online("red"));
        assertFalse(profile.online("gold"));
        assertFalse(profile.online("other"));
        assertTrue(profile.local("red"));
        assertFalse(profile.local("gold"));
        assertFalse(profile.local("other"));
        Directory verified=new Directory(policy(),true);
        assertTrue(verified.online("gold"));
        JSONObject revoked=policy();
        revoked.getJSONObject("permissions").put("adult",false);
        assertFalse(new Directory(revoked,true).online("gold"));
        JSONObject raw=item("red","abc",false);
        JSONArray list=new JSONArray().put(raw).put(raw).put(item("other","x",false)).put(item("red","y",true));
        List<Library.Show> visible=profile.shows("red",list);
        assertEquals(1,visible.size());
        assertEquals("abc",visible.get(0).latest().id);
        assertEquals("/api/tv/asset/red-456.jpg",visible.get(0).latest().poster);
    }
    @Test public void availabilityAndIdentityKeepHolesAndResolveOnlyRequestedSeries()throws Exception{
        Directory profile=new Directory(policy(),false);
        JSONObject row=item("red","a1",false).put("episodes",new JSONArray()
            .put(episode(147,true)).put(episode(148,false)).put(episode(149,true)).put(episode(150,true)));
        Library.Season season=profile.shows("red",new JSONArray().put(row)).get(0).latest();
        Library.Detail detail=profile.detail(season,row);
        assertEquals(3,detail.episodes.size());
        assertEquals(0,detail.index("e147"));
        assertEquals(-1,detail.index("e148"));
        assertEquals(-1,detail.next(0));
        assertEquals(2,detail.next(1));
        assertEquals("e149",detail.episodes.get(1).id);
        row.put("id","a2");
        assertThrows(IOException.class,()->profile.detail(season,row));
        row.put("id","a1").put("adult",true);
        assertThrows(IOException.class,()->profile.detail(season,row));
        row.put("adult",false).put("orderPending",true);
        assertEquals(-1,profile.detail(season,row).next(1));
    }
    @Test public void onlySameSiteTicketsAndStableEpisodeCanPlay()throws Exception{
        JSONObject ready=new JSONObject().put("source","red").put("id","a1").put("episodeId","e1")
            .put("url","/api/tv/asset/red-456.m3u8").put("type","hls");
        Directory.Video online=new Directory.Video(ready,"red","a1","e1");
        assertFalse(online.local);
        assertTrue(online.options.get(0).hls);
        assertThrows(IOException.class,()->new Directory.Video(ready,"blue","a1","e1"));
        assertThrows(IOException.class,()->new Directory.Video(ready,"red","a1","e2"));
        for(String url:new String[]{"https://foreign.invalid/movie","file:///data/private","//foreign.invalid/movie",
                "/api/tv/../auth/me","/api/auth/me","/api/tv/asset/one?at=x","/api/tv/asset/%2e%2e/auth"}) {
            ready.put("url",url);
            assertThrows(url,IOException.class,()->new Directory.Video(ready,"red","a1","e1"));
        }
        ready.put("local",true).put("url","/api/downloads/dl-a-123456/episodes/3").put("type","mp4");
        assertTrue(new Directory.Video(ready,"red","a1","e1").local);
    }
    @Test public void protectedTvDoesNotDowngradeToGuestWhenMeIsUnavailable()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Station tv=new Station(service.url("/").toString(),"site","session",true);
            service.enqueue(new MockResponse().setResponseCode(404));
            assertThrows(IOException.class,()->Directory.fetch(tv,false));
            assertEquals(1,service.getRequestCount());
            assertTrue(service.takeRequest().getPath().startsWith("/api/tv/me"));
            service.enqueue(new MockResponse().setBody(policy().toString()));
            Directory profile=Directory.fetch(tv,false);
            service.enqueue(new MockResponse().setBody("{\"items\":[],\"hasMore\":false}"));
            assertFalse(profile.page(tv,"red","山 海",2).hasMore);
            service.takeRequest();
            RecordedRequest r=service.takeRequest();
            assertEquals("session",r.getHeader("X-Auth-Token"));
            assertEquals("red",r.getRequestUrl().queryParameter("source"));
            assertEquals("山 海",r.getRequestUrl().queryParameter("q"));
            assertNotEquals("1",r.getRequestUrl().queryParameter("adult"));
            assertThrows(IOException.class,()->profile.page(tv,"other","",1));
            assertEquals(3,service.getRequestCount());
        }
    }

    @Test public void permissionRefreshDetectsDynamicSourceChanges()throws Exception{
        Directory a=new Directory(policy(),false);
        assertTrue(a.sameAs(new Directory(policy(),false)));
        JSONObject registered=policy();
        JSONObject provider=new JSONObject().put("id","qa.x4-new").put("name","山谷剧场");
        JSONObject permissions=registered.getJSONObject("permissions");
        JSONArray rows=permissions.getJSONArray("platforms");
        rows.put(provider);
        Directory b=new Directory(registered,false);
        assertFalse(a.sameAs(b));
        assertTrue(b.online("qa.x4-new"));
        provider.put("name","春日剧场");
        Directory c=new Directory(registered,false);
        assertFalse(c.sameAs(b));
        assertEquals("山谷剧场",b.sources.get("qa.x4-new"));
        assertEquals("春日剧场",c.sources.get("qa.x4-new"));
        rows.put(2,rows.get(0)).put(0,provider);
        Directory d=new Directory(registered,false);
        assertFalse(d.sameAs(c));
        permissions.getJSONArray("localSources").put("qa.x4-new");
        assertFalse(d.sameAs(new Directory(registered,false)));
        assertFalse(a.sameAs(new Directory(policy(),true)));
        permissions.put("platforms",new JSONArray()).put("localSources",new JSONArray());
        Directory blocked=new Directory(registered,false);
        assertFalse(blocked.online("qa.x4-new") || blocked.local("qa.x4-new"));
    }

    @Test public void qualityIsSelectedByUniqueLabelAcrossEpisodeTickets()throws Exception{
        String prefix="/api/tv/asset/";
        JSONArray rows=new JSONArray()
            .put(new JSONObject().put("url",prefix+"low.mp4").put("label","360P"))
            .put(new JSONObject().put("url",prefix+"medium.mp4").put("label","480P"));
        JSONObject ticket=new JSONObject().put("url",prefix+"main.mp4").put("options",rows);
        Directory.Video video=new Directory.Video(ticket,"a","b","c");
        assertEquals(2,video.matchVariant("480P"));
        assertEquals(1,video.matchVariant("360P"));
        assertEquals(0,video.matchVariant("720P"));
        assertEquals(0,video.matchVariant(""));
        rows.put(new JSONObject().put("url",prefix+"another.mp4").put("label","480P"));
        assertEquals(0,new Directory.Video(ticket,"a","b","c").matchVariant("480P"));
    }

    @Test public void localEyeCannotOpenMatureOnlineSearchOrPlatform()throws Exception{
        Directory local=new Directory(policy(),true,true);
        assertTrue(local.localAdult);
        assertFalse(local.adult);
        assertFalse(local.online("gold"));
        assertTrue(local.online("red"));
        JSONObject mature=item("red","m1",true);
        assertTrue(local.allowedLocal(mature));
        assertFalse(local.allowed(mature));
        assertTrue(local.shows("red",new JSONArray().put(mature)).isEmpty());
        assertEquals(1,local.shelf(new JSONArray().put(mature)).length());
        assertFalse(local.allowedLocal(mature.put("hidden",true)));
        assertFalse(local.sameAs(new Directory(policy(),false)));
        JSONObject revoked=policy();
        revoked.getJSONObject("permissions").put("adult",false);
        assertFalse(new Directory(revoked,true,true).localAdult);
    }
}
