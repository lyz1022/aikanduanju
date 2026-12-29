package cn.aikanduanju.tv;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class ProgressBoundaryTest {
    @Test public void exactThresholdExcludesPauseBufferingAndSeeking() throws Exception {
        try(MockWebServer web=new MockWebServer()){
            Station station=new Station(web.url("/").toString(),"","fixture",true);
            web.enqueue(new MockResponse().setBody("{\"session\":\"demo\",\"version\":1}"));
            for(int i=0;i<5;i++)web.enqueue(new MockResponse().setBody("{}"));
            Library.Season season=new Library.Season(new JSONObject("{source:'red',seriesId:'42',title:'云上'}"));
            Library.Episode episode=new Library.Episode(new JSONObject("{id:'ep2',number:2}"),false,true);
            Progress progress=new Progress(Runnable::run,null,station,season,episode,1,r->fail());
            progress.running(true,100);
            progress.save(9100,9000,100000,false,true);
            progress.running(false,9100);
            progress.save(70000,83000,100000,false,true);
            progress.running(true,80100);
            progress.save(81100,84000,100000,false,true);
            progress.save(81101,84001,0,false,true);
            assertEquals(1,web.getRequestCount());
            assertEquals("/api/me/play-sessions",web.takeRequest().getPath());
            assertEquals(0,season.lastPlayed);
            progress.save(81101,84001,100000,false,true);
            RecordedRequest written=web.takeRequest();
            assertEquals("PUT",written.getMethod());
            assertEquals("/api/me/history",written.getPath());
            JSONObject data=new JSONObject(written.getBody().readUtf8());
            assertEquals(10001,data.getLong("watchedMs"));
            assertEquals("ep2",data.getString("episodeId"));
            assertEquals(84001,season.resumeMs);
            assertFalse(episode.complete);
            progress.save(92100,95000,100000,false,true);
            assertTrue(episode.complete);
            progress.save(92101,40000,100000,true,false);
            assertTrue(episode.complete);
            assertEquals(5,web.getRequestCount());
        }
    }
}
