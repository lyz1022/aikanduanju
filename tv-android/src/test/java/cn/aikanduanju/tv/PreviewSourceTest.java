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
    @Test public void unapprovedOrStaleRecordsKeepArtworkInsteadOfOpeningAnotherEpisode() throws Exception {
        Library.Season season=new Library.Season(row());
        assertFalse(PreviewSource.eligible(policy(true),season));
        assertFalse(PreviewSource.eligible(policy(false),new Library.Season(row().put("adult",true))));
        assertFalse(PreviewSource.eligible(policy(false),new Library.Season(row().put("source","lost"))));
        season.ratio=.96;
        assertFalse(PreviewSource.eligible(policy(false),season));
        try(MockWebServer server=new MockWebServer()){
            Station station=preview(server);
            server.enqueue(new MockResponse().setBody(new JSONObject().put("items",new JSONArray().put(row())).toString()));
            assertThrows(IOException.class,()->PreviewSource.resolve(station,policy(false),new Library.Season(row())));
            assertEquals(1,server.getRequestCount());
        }
    }
}
