package cn.aikanduanju.tv;

import org.json.*;
import java.util.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;
import static org.junit.Assert.*;

public class WatchShelfTest {
    private Directory grants(boolean local)throws Exception{
        return new Directory(new JSONObject("{permissions:{local:"+local+",platforms:[{id:'s',name:'短剧'}]}}"),false);
    }
    private JSONObject mark(String id,int at,int pos)throws Exception{
        return new JSONObject().put("source","s").put("id",id).put("title","云上")
            .put("episodeId","e7").put("at",at).put("pos",pos).put("dur",100);
    }
    private Library.Season local(String id)throws Exception{
        return new Library.Season(new JSONObject().put("source","s").put("seriesId",id).put("title","云上")
            .put("season",1).put("ready",1).put("total",1).put("episodes",new JSONArray().put(new JSONArray().put("e7").put(7))));
    }
    @Test public void newestAuthorizedUnfinishedMarkWinsWithoutUsingTitleOrArrayPosition()throws Exception{
        Library.Season s=local("1");
        JSONArray rows=new JSONArray().put(mark("1",100,62)).put(mark("1",80,5)).put(mark("2",150,96))
            .put(mark("3",180,8).put("adult",true)).put(mark("4",200,9).put("source","other"));
        WatchShelf shelf=new WatchShelf(grants(true),Collections.singletonList(Library.Show.online(s)),rows);
        assertEquals(2,shelf.history().size());
        assertSame(s,shelf.first().latest());
        assertEquals(62000,s.resumeMs);
        Library.Show fresh=grants(true).shows("s",new JSONArray().put(mark("1",80,2))).get(0);
        shelf.project(fresh);
        assertEquals(62000,fresh.latest().resumeMs);
        assertEquals(0,fresh.latest().resumeNumber);
        assertFalse(shelf.marks.containsKey("s\n3"));
    }
    @Test public void noLocalRightsAndStaleRecordsDoNotCreateFalseResume()throws Exception{
        WatchShelf shelf=new WatchShelf(grants(false),Collections.emptyList(),
                new JSONArray().put(mark("5",12,95)).put(mark("6",13,101)).put(mark("7",14,40).put("episodeId","")));
        assertNull(shelf.first());
        assertEquals(1,shelf.history().size());
        WatchShelf empty=new WatchShelf(grants(false),Collections.emptyList(),new JSONArray());
        assertNull(empty.first());assertTrue(empty.history().isEmpty());
    }
    @Test public void visitMetadataCannotCrossDeclaredSeasonBoundaries()throws Exception{
        Library.Season one=local("1"),two=one.copy();
        two.number=2;
        WatchShelf shelf=new WatchShelf(grants(true),Collections.emptyList(),new JSONArray());
        shelf.remember(one,new Library.Detail(new JSONObject()));
        assertNotNull(shelf.verified(one));
        assertNull(shelf.verified(two));
        one.apply(mark("1",9,33));
        assertNull(shelf.verified(one));
    }
    @Test public void completedEpisodeOffersOnlyAnAuthorizedAdjacentSuccessorWithoutStartingPlayback()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            Station read=new Station(server.url("/").toString(),"","fixture",true).summary(1000);
            for(int after:new int[]{8,9}){
                WatchShelf shelf=new WatchShelf(grants(false),Collections.emptyList(),
                    new JSONArray().put(mark("7",20,100)).put(mark("8",10,100)));
                server.enqueue(new MockResponse().setBody("{\"source\":\"s\",\"id\":\"7\",\"episodes\":["+
                    "{\"id\":\"e7\",\"number\":7,\"available\":true},"+
                    "{\"id\":\"next\",\"number\":"+after+",\"available\":true}]}"));
                shelf.prepare(read);
                assertNull(shelf.first());
                assertEquals(after==8,shelf.following()!=null);
                assertEquals(after==8,ChannelCatalog.build(Collections.emptyList(),shelf.featuredHistory(),
                    Collections.emptyList(),shelf.following()).rows.containsKey("接着看"));
                RecordedRequest req=server.takeRequest();
                assertEquals("GET",req.getMethod());
                assertEquals("/api/tv/detail",req.getRequestUrl().encodedPath());
            }
            assertThrows(java.io.IOException.class,()->read.call("POST","/api/tv/play",new JSONObject()));
            assertEquals(2,server.getRequestCount());
        }
    }
    @Test public void emptyCatalogHasNoInventedRowAndAVerifiedMissingTargetDoesNotHideOtherHistory()throws Exception{
        assertTrue(ChannelCatalog.build(Collections.emptyList(),Collections.emptyList(),Collections.emptyList()).rows.isEmpty());
        WatchShelf shelf=new WatchShelf(grants(false),Collections.emptyList(),
            new JSONArray().put(mark("1",20,20)).put(mark("2",10,10)));
        shelf.remember(shelf.first().latest(),new Library.Detail(new JSONObject()));
        assertEquals("2",shelf.featuredHistory().get(0).latest().id);
        assertEquals(2,shelf.history().size());
    }
    @Test public void freshFavoriteUsesVerifiedEpisodeNumberEvenWhenTimestampsMatch()throws Exception{
        Library.Season s=local("1");
        WatchShelf shelf=new WatchShelf(grants(true),Collections.singletonList(Library.Show.online(s)),new JSONArray().put(mark("1",5,10)));
        s.resumeNumber=7;
        Library.Show fresh=grants(true).shows("s",new JSONArray().put(mark("1",5,10))).get(0);
        shelf.project(fresh);
        assertEquals(7,fresh.latest().resumeNumber);
        assertEquals(10000,fresh.latest().resumeMs);
        assertEquals(1,shelf.history().size());
    }
}
