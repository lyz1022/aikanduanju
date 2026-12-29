package cn.aikanduanju.tv;

import java.io.IOException;
import org.json.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;
import static org.junit.Assert.*;

public class PreviewSourceTest {
    private Directory policy(boolean limited) throws JSONException {
        return new Directory(new JSONObject().put("permissions",new JSONObject().put("viewing",true)
            .put("limited",limited).put("local",true).put("platforms",new JSONArray()
            .put(new JSONObject().put("id","red").put("name","单平台")))),false);
    }
    private JSONObject row()throws JSONException{
        return new JSONObject().put("source","red").put("seriesId","7").put("title","示例")
            .put("resume",new JSONObject().put("at",1234).put("pos",35.0).put("dur",120).put("id","e7"));
    }
    private Station preview(MockWebServer server){
        return new Station(server.url("/").toString(),"","fixture",true).preview();
    }
    private Library.Season point(double pos,double dur,boolean online)throws JSONException{
        JSONObject entry=row();
        entry.getJSONObject("resume").put("pos",pos).put("dur",dur);
        return new Library.Season(entry,online);
    }
    @Test public void actionRoundTripDoesNotRestartTheSamePreview() throws Exception {
        PreviewSource.Selection selection=new PreviewSource.Selection();
        Library.Season first=new Library.Season(row()),second=new Library.Season(row().put("seriesId","8"));
        assertTrue(selection.enter(1,first));
        assertTrue(selection.enter(1,first));
        selection.started();
        assertFalse(selection.enter(1,new Library.Season(row())));
        assertTrue(selection.enter(1,second));
        selection.started();
        assertTrue(selection.enter(1,first));
        selection.started();
        first.resumeMs++;
        assertTrue(selection.enter(1,first));
        selection.started();
        assertTrue(selection.enter(2,first));
    }
    @Test public void realResumeIdAndTimeWithNoSessionOrRecord() throws Exception {
        try(MockWebServer server=new MockWebServer()){
            Station station=preview(server);
            JSONObject data=row().put("episodes",new JSONArray()
                .put(new JSONObject().put("id","e6").put("number",6).put("status","ready").put("file","/api/downloads/d/episodes/0"))
                .put(new JSONObject().put("id","e7").put("number",7).put("status","ready").put("file","/api/downloads/d/episodes/1")));
            server.enqueue(new MockResponse().setBody(new JSONObject().put("items",new JSONArray().put(data)).toString()));
            Library.Season season=new Library.Season(data);
            PreviewSource clip=PreviewSource.resolve(station,policy(false),season);
            assertEquals("/api/downloads/d/episodes/1",clip.path);
            assertEquals(35000,clip.start);assertEquals(43000,clip.end);
            assertTrue(clip.end-clip.start<=10000);
            assertEquals(35000,season.resumeMs);assertEquals(1234,season.lastPlayed);
            assertEquals("e7",season.resumeId);
            assertEquals(1,server.getRequestCount());
            RecordedRequest only=server.takeRequest();
            assertEquals("GET",only.getMethod());
            assertTrue(only.getPath().startsWith("/api/offline?view=season"));
            assertNull(only.getHeader("X-Aikan-Viewing"));
        }
    }
    @Test public void remoteUsesTicketButCannotWrite() throws Exception {
        try(MockWebServer server=new MockWebServer()){
            Station station=preview(server);
            server.enqueue(new MockResponse().setBody("{\"url\":\"/api/tv/asset/f.m3u8\",\"type\":\"hls\"}"));
            PreviewSource clip=PreviewSource.resolve(station,policy(false),new Library.Season(row(),true));
            assertTrue(clip.hls);assertEquals(35000,clip.start);
            RecordedRequest req=server.takeRequest();
            assertEquals("/api/tv/play",req.getPath());
            assertNull(req.getHeader("X-Aikan-Viewing"));
            assertEquals("e7",new JSONObject(req.getBody().readUtf8()).getString("episodeId"));
            for(String path:new String[]{"/api/me/play-sessions","/api/me/play-sessions/status","/api/tv/viewing/pulse",
                    "/api/play-metrics/sample","/api/offline/progress","/api/me/history"}){
                try{station.call(path.endsWith("history")?"PUT":"POST",path,new JSONObject());fail(path);}
                catch(IOException expected){assertEquals("预览请求超出范围",expected.getMessage());}
            }
            assertEquals(1,server.getRequestCount());
        }
    }
    @Test public void mergedShelfOnlyPreviewsTheVerifiedSavedEpisode() throws Exception {
        Library.Season s=new Library.Season(row());
        Library.Detail directory=new Library.Detail(new JSONObject().put("episodes",new JSONArray()
            .put(new JSONObject().put("id","e7").put("number",7).put("available",true))),true);
        directory.apply(s,false);
        try(MockWebServer web=new MockWebServer()){
            Station station=preview(web);
            web.enqueue(new MockResponse().setBody("{\"url\":\"/api/tv/asset/episode.mp4\"}"));
            PreviewSource clip=PreviewSource.resolve(station,policy(false),s,directory);
            assertEquals(35000,clip.start);
            RecordedRequest req=web.takeRequest();
            assertEquals("e7",new JSONObject(req.getBody().readUtf8()).getString("episodeId"));
            assertNull(req.getHeader("X-Aikan-Viewing"));
            s.resumeId="e6";
            assertThrows(IOException.class,()->PreviewSource.resolve(station,policy(false),s,directory));
            assertEquals(1,web.getRequestCount());
        }
    }
    @Test public void tailWindowStaysInsideTheSavedEpisodeAndPreservesPlaybackPosition() throws Exception {
        try(MockWebServer web=new MockWebServer()){
            Station station=preview(web);
            for(long[] sample:new long[][]{
                    {100,120,100,108},{112,120,112,120},{113,120,112,120},
                    {380,400,392,400},{120,120,112,120},{3,3,0,3}}){
                Library.Season s=point(sample[0],sample[1],true);
                web.enqueue(new MockResponse().setBody("{\"url\":\"/api/tv/asset/episode.mp4\"}"));
                PreviewSource clip=PreviewSource.resolve(station,policy(false),s);
                assertEquals(sample[2]*1000,clip.start);
                assertEquals(sample[3]*1000,clip.end);
                assertEquals(sample[0]*1000,s.resumeMs);
                assertEquals(sample[1]*1000,s.resumeDurationMs);
                assertEquals("e7",s.resumeId);
                RecordedRequest req=web.takeRequest();
                assertEquals("/api/tv/play",req.getPath());
                assertNull(req.getHeader("X-Aikan-Viewing"));
                assertEquals("e7",new JSONObject(req.getBody().readUtf8()).getString("episodeId"));
            }
            assertEquals(6,web.getRequestCount());
        }
    }
    @Test public void completedHistoryPreviewsOriginalEvenWhenConfirmWouldStartNext() throws Exception {
        try(MockWebServer web=new MockWebServer()){
            Station station=preview(web);
            for(boolean hasNext:new boolean[]{false,true}){
                Library.Season s=point(120,120,false);
                JSONArray entries=new JSONArray().put(new JSONObject("{id:'e7',number:7,available:true}"));
                if(hasNext)entries.put(new JSONObject("{id:'e8',number:8,available:true}"));
                Library.Detail d=new Library.Detail(new JSONObject().put("episodes",entries),true);
                d.apply(s,false);
                assertEquals(hasNext?1:-1,d.continuation(s));
                web.enqueue(new MockResponse().setBody("{\"url\":\"/api/tv/asset/episode.m3u8\"}"));
                PreviewSource clip=PreviewSource.resolve(station,policy(false),s,d);
                assertEquals(112000,clip.start);
                assertTrue(clip.hls);
                assertEquals("e7",new JSONObject(web.takeRequest().getBody().readUtf8()).getString("episodeId"));
                assertEquals(hasNext?1:-1,d.continuation(s));
                assertTrue(s.completed());
            }
        }
    }
    @Test public void localTailHonorsNewerPositionForTheSameIdOnly() throws Exception {
        try(MockWebServer web=new MockWebServer()){
            Station station=preview(web);
            Library.Season s=point(120,120,false);
            JSONObject episode=new JSONObject().put("id","e7").put("number",7).put("status","ready")
                .put("file","/api/downloads/d/episodes/6").put("dur",120);
            JSONObject data=row().put("episodes",new JSONArray().put(episode));
            for(long[] mark:new long[][]{{0,0,112},{2000,10,10},{3000,120,112}}){
                episode.put("at",mark[0]).put("pos",mark[1]);
                web.enqueue(new MockResponse().setBody(new JSONObject().put("items",new JSONArray().put(data)).toString()));
                PreviewSource clip=PreviewSource.resolve(station,policy(false),s);
                assertEquals(mark[2]*1000,clip.start);
                assertEquals("/api/downloads/d/episodes/6",clip.path);
                assertEquals(120000,s.resumeMs);
                assertTrue(s.completed());
                assertEquals("GET",web.takeRequest().getMethod());
            }
            assertEquals(3,web.getRequestCount());
        }
    }
    @Test public void completedRecordsStillRequireKnownDurationAndUnambiguousRights() throws Exception {
        Library.Season s=point(120,120,true);
        assertTrue(PreviewSource.eligible(policy(false),s));
        assertFalse(PreviewSource.eligible(policy(true),s));
        assertFalse(PreviewSource.eligible(policy(false),point(120,119,true)));
        assertFalse(PreviewSource.eligible(policy(false),point(120,0,true)));
        try(MockWebServer web=new MockWebServer()){
            Station station=preview(web);
            for(boolean pending:new boolean[]{true,false}){
                JSONArray entries=new JSONArray().put(new JSONObject("{id:'e7',number:7,available:true}"));
                if(!pending)entries.put(new JSONObject("{id:'different',number:7,available:true}"));
                Library.Detail d=new Library.Detail(new JSONObject().put("orderPending",pending).put("episodes",entries),true);
                d.apply(s,false);
                assertThrows(IOException.class,()->PreviewSource.resolve(station,policy(false),s,d));
            }
            assertEquals(0,web.getRequestCount());
        }
    }
    @Test public void unapprovedOrStaleRecordsKeepArtworkInsteadOfOpeningAnotherEpisode() throws Exception {
        Library.Season season=new Library.Season(row());
        assertFalse(PreviewSource.eligible(policy(true),season));
        assertFalse(PreviewSource.eligible(policy(false),new Library.Season(row().put("adult",true))));
        assertFalse(PreviewSource.eligible(policy(false),new Library.Season(row().put("source","lost"))));
        season.resumeDurationMs=0;
        assertFalse(PreviewSource.eligible(policy(false),season));
        try(MockWebServer server=new MockWebServer()){
            Station station=preview(server);
            server.enqueue(new MockResponse().setBody(new JSONObject().put("items",new JSONArray().put(row())).toString()));
            assertThrows(IOException.class,()->PreviewSource.resolve(station,policy(false),new Library.Season(row())));
            assertEquals(1,server.getRequestCount());
        }
    }
}
