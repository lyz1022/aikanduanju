package cn.aikanduanju.tv;

import java.util.concurrent.atomic.AtomicInteger;
import java.util.Arrays;
import java.io.IOException;
import okhttp3.*;
import okhttp3.mockwebserver.*;
import okio.Buffer;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class NextEpisodeTest {
    private static final String PATH="/api/downloads/dl-test-123456/episodes/1";
    private final AtomicInteger hits=new AtomicInteger();
    private final byte[] bytes=new byte[96000];
    private final Library.Season season;
    private final Library.Episode ep;
    private final Directory user;
    public NextEpisodeTest()throws Exception{
        Arrays.fill(bytes,(byte)35);
        season=new Library.Season(new JSONObject().put("source","red").put("seriesId","42"));
        ep=new Library.Episode(new JSONObject().put("id","e2").put("file",PATH).put("number",2),false);
        user=new Directory(new DirectoryTest().policy(),false);
    }
    private Station site(MockWebServer server){
        return new Station(server.url("/").toString(),"","test",true);
    }
    private MockResponse full(){
        return new MockResponse().setHeader("Content-Type","video/mp4").setBody(new Buffer().write(bytes));
    }
    private MockResponse range(){
        return new MockResponse().setResponseCode(206).setHeader("Content-Range","bytes 0-4095/"+bytes.length)
            .setBody(new Buffer().write(bytes,0,4096));
    }
    private NextEpisode open(Station station,MockWebServer server)throws Exception{
        NextEpisode n=new NextEpisode(station,user,season,ep,50,true);
        server.enqueue(full());
        n.start(Runnable::run);
        assertTrue(n.ready());
        RecordedRequest req=server.takeRequest();
        assertEquals(PATH,req.getPath());
        assertNull(req.getHeader("X-Aikan-Viewing"));
        assertEquals("test",req.getHeader("X-Auth-Token"));
        return n;
    }
    private Response use(Station station,NextEpisode n,String url)throws Exception{
        OkHttpClient client=station.http.newBuilder().addInterceptor(chain->{
            Response r=n.take(chain,hits::incrementAndGet);
            return r!=null?r:chain.proceed(chain.request());
        }).build();
        return client.newCall(new Request.Builder().url(station.address()+url).build()).execute();
    }
    @Test public void windowFollowsPlaybackSpeed(){
        assertFalse(NextEpisode.inWindow(60000,54999,1f));
        assertTrue(NextEpisode.inWindow(60000,55000,1f));
        assertTrue(NextEpisode.inWindow(60000,50000,2f));
        assertFalse(NextEpisode.inWindow(60000,55000,.75f));
        assertFalse(NextEpisode.inWindow(-1,0,1));
        assertFalse(NextEpisode.inWindow(60000,60000,1));
    }
    @Test public void onlySameMemberSeasonAndExactEpisodeBeforeExpiry()throws Exception{
        Station station=new Station("http://127.0.0.1","","test",true);
        NextEpisode n=new NextEpisode(station,user,season,ep,100,true);
        assertTrue(n.matches(station,user,season,ep,5000));
        assertFalse(n.matches(station,user,season,ep,11000));
        assertFalse(n.matches(station,user,season.copy(),ep,1500));
        assertFalse(n.matches(station,new Directory(new DirectoryTest().policy(),false),season,ep,1500));
        assertFalse(n.matches(station,user,season,new Library.Episode(new JSONObject(),false),1500));
        JSONObject before=new DirectoryTest().policy();
        before.getJSONObject("permissions").put("viewing",true).put("limited",true);
        assertFalse(NextEpisode.eligible(new Directory(before,false),season,ep));
        assertFalse(NextEpisode.eligible(user,new Library.Season(new JSONObject().put("source","red").put("adult",true)),ep));
        n.cancel();assertFalse(n.matches(station,user,season,ep,1500));
    }
    @Test public void liveProbeThenConsumeSameResponseOnce()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            Station station=site(server);
            NextEpisode n=open(station,server);
            server.enqueue(range());
            try(Response r=use(station,n,PATH)){
                assertEquals(200,r.code());assertArrayEquals(bytes,r.body().bytes());
            }
            assertEquals("bytes=0-4095",server.takeRequest().getHeader("Range"));
            assertTrue(n.consumed());
            assertEquals(1,hits.get());
            server.enqueue(new MockResponse().setBody("fresh"));
            try(Response r=use(station,n,PATH)){assertEquals("fresh",r.body().string());}
            assertEquals(1,hits.get());assertFalse(n.ready());n.cancel();
        }
    }
    @Test public void changingPathDoesNotConsumeAnotherEpisodeAndRevocationWins()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            Station station=site(server);
            NextEpisode n=open(station,server);
            server.enqueue(new MockResponse().setResponseCode(200).setBody("different episode"));
            try(Response r=use(station,n,PATH+"2")){assertEquals("different episode",r.body().string());}
            assertTrue(n.ready());
            server.enqueue(new MockResponse().setResponseCode(403));
            try(Response r=use(station,n,PATH)){assertEquals(403,r.code());}
            assertEquals(0,hits.get());n.cancel();
        }
    }
    @Test public void changedFileOrImpreciseRangeNeverReusesPreparedBytes()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            Station station=site(server);
            for(MockResponse check:new MockResponse[]{range().setHeader("ETag","new"),
                    range().setHeader("Content-Range","bytes 0-4095/100000"),
                    range().setBody(new Buffer().write(new byte[4096]))}){
                NextEpisode n=open(station,server);
                server.enqueue(check);server.enqueue(new MockResponse().setBody("updated"));
                try(Response r=use(station,n,PATH)){assertEquals("updated",r.body().string());}
                server.takeRequest();server.takeRequest();
                assertFalse(n.ready());assertEquals(0,hits.get());
                assertFalse(n.consumed());
                n.cancel();
            }
        }
    }
    @Test public void cancelledResponseAndLateExecutionCannotBeClaimed()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            Station station=site(server);
            NextEpisode n=open(station,server);
            n.cancel();n.cancel();n.start(Runnable::run);
            assertFalse(n.ready());assertEquals(1,server.getRequestCount());
            assertThrows(IOException.class,()->station.playbackTicket().json("/api/tv/home"));
        }
    }
}
