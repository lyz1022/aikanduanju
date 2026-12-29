package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.mockwebserver.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class SeasonCatalogTest {
    private final DirectoryTest data=new DirectoryTest();
    private JSONObject disk(int... numbers)throws Exception{
        JSONArray episodes=new JSONArray();
        for(int n:numbers)episodes.put(new JSONObject().put("id","e"+n).put("number",n)
            .put("status","ready").put("file","/api/downloads/demo/episodes/"+(n-1)));
        return new JSONObject().put("source","red").put("seriesId","101").put("title","云上")
            .put("season",1).put("total",numbers.length).put("ready",numbers.length).put("episodes",episodes);
    }
    private JSONObject catalog(int length)throws Exception{
        JSONArray episodes=new JSONArray();
        for(int i=1;i<=length;i++)if(i!=4)episodes.put(data.episode(i,true));
        return data.item("red","101",false).put("season",1).put("totalEpisodes",length).put("episodes",episodes);
    }
    private JSONObject mark(String id,int pos,long at)throws Exception{
        return new JSONObject().put("id",id).put("pos",pos).put("dur",35).put("at",at);
    }
    private Directory policy()throws Exception{return new Directory(data.policy(),false);}
    private static MockResponse ok(JSONObject row){return new MockResponse().setBody(row.toString());}
    private static MockResponse local(JSONObject row)throws Exception{
        return ok(new JSONObject().put("items",new JSONArray().put(row)));
    }
    private static Station station(MockWebServer web){
        return new Station(web.url("/").toString(),"","fixture",true);
    }
    private Library.Detail load(Station station,Directory policy,Library.Season target,Library.Season copy)throws Exception{
        return SeasonCatalog.load(station,policy,Library.Show.online(target),target,
            copy==null?Collections.emptyMap():Collections.singletonMap(copy.key(),copy));
    }

    @Test public void localFilesCanPlayDuringHandoffWithoutSharingMutableEpisodes()throws Exception{
        Queue<Runnable> pending=new ArrayDeque<>();
        try(MockWebServer web=new MockWebServer()){
            Station origin=station(web);
            Directory member=policy();
            JSONObject row=disk(1,3).put("resume",mark("e3",12,10));
            Library.Season target=new Library.Season(row);
            SeasonCatalog.Read request=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                Collections.emptyMap(),Runnable::run);
            web.enqueue(local(row));
            web.enqueue(ok(catalog(6)));
            List<Library.Detail> results=new ArrayList<>(),early=new ArrayList<>();
            request.start(pending::add,(d,e)->fail("left shelf"));
            pending.remove().run();
            request.listen((d,e)->{assertNull(e);results.add(d);});
            request.onLocal(early::add);
            assertEquals(1,early.size());
            Library.Detail files=early.get(0);
            files.apply(target,false);
            assertTrue(files.supplementing&&files.partial&&!files.retryable);
            assertEquals(2,files.numbered);
            assertEquals(1,files.continuation(target));
            assertEquals(-1,files.next(0));
            Library.Episode playing=files.episodes.get(1);
            assertEquals("/api/downloads/demo/episodes/2",playing.file);
            assertFalse(playing.online);
            assertEquals(12000,playing.resume());
            assertTrue(results.isEmpty());
            assertEquals(1,web.getRequestCount());
            playing.when=123;playing.position=18000;
            pending.remove().run();
            Library.Detail full=results.get(0);
            assertEquals(5,full.numbered);
            assertFalse(full.supplementing||full.partial);
            assertEquals(2,PlayerMenus.playingIndex(full,playing));
            assertNotSame(playing,full.episodes.get(2));
            assertNotEquals(18000,full.episodes.get(2).position);
            SeasonCatalog.carryProgress(files,full);
            full.apply(target,false);
            assertEquals(18000,full.episodes.get(2).position);
            assertEquals(1,full.next(0));
            assertEquals(2,web.getRequestCount());
            assertEquals(1,early.size());
        }
    }
    @Test public void noEarlyPlayForUncertainOrderOrAfterCancellation()throws Exception{
        try(MockWebServer web=new MockWebServer()){
            Station origin=station(web);
            Directory member=policy();
            JSONObject duplicate=disk(1,2);
            duplicate.getJSONArray("episodes").getJSONObject(1).put("id","e1");
            List<JSONObject> rejected=Arrays.asList(disk(1,2).put("orderPending",true),disk(1,1),duplicate,disk());
            List<JSONObject> samples=new ArrayList<>(rejected);
            samples.add(disk(31,32));samples.add(disk(1,3));
            for(JSONObject row:samples){
                Library.Season target=new Library.Season(row);
                Queue<Runnable> pending=new ArrayDeque<>(),ui=new ArrayDeque<>();
                SeasonCatalog.Read request=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                    Collections.emptyMap(),ui::add);
                request.onLocal(d->fail("invalid or cancelled"));
                web.enqueue(local(row));
                request.start(pending::add,(d,e)->fail("cancelled"));
                pending.remove().run();
                assertEquals(rejected.contains(row)?0:1,ui.size());
                request.cancel();
                while(!ui.isEmpty())ui.remove().run();
                pending.remove().run();
            }
            assertEquals(samples.size(),web.getRequestCount());
        }
    }
    @Test public void lateDenialIsDeliveredAndNoOnlineRowCanAdoptAnEarlyGrant()throws Exception{
        JSONObject row=disk(1,3);
        try(MockWebServer web=new MockWebServer()){
            for(MockResponse rejection:Arrays.asList(new MockResponse().setResponseCode(401),
                    new MockResponse().setResponseCode(403),new MockResponse().setResponseCode(503)
                    .setBody("{\"code\":\"BUSY\"}"),new MockResponse().setResponseCode(403)
                    .setBody("{\"code\":\"WATCH_LIMIT\",\"reason\":\"daily\"}"))){
                Library.Season target=new Library.Season(row);
                SeasonCatalog.Read request=new SeasonCatalog.Read(station(web),policy(),Library.Show.online(target),
                    target,Collections.emptyMap(),Runnable::run);
                List<Library.Detail> first=new ArrayList<>();
                List<Exception> errors=new ArrayList<>();
                web.enqueue(local(row));web.enqueue(rejection);
                request.onLocal(first::add);
                request.start(Runnable::run,(d,e)->{assertNull(d);errors.add(e);});
                assertEquals(1,first.size());
                assertEquals(1,errors.size());
                assertTrue(errors.get(0) instanceof Station.Denied||errors.get(0) instanceof Station.Limit);
            }
            Library.Season fromOnline=new Library.Season(row,true);
            SeasonCatalog.Read request=new SeasonCatalog.Read(station(web),policy(),Library.Show.online(fromOnline),
                fromOnline,Collections.singletonMap(fromOnline.key(),new Library.Season(row)),Runnable::run);
            web.enqueue(local(row));web.enqueue(ok(catalog(3)));
            request.onLocal(d->fail("online entry"));
            request.start(Runnable::run,(d,e)->{assertNull(e);assertEquals(3,d.numbered);});
        }
    }
    @Test public void focusedReadOverlapsBothSourcesAndTransfersExactlyOnce()throws Exception{
        JSONObject files=disk(1);
        MockResponse local=local(files),online=ok(catalog(151));
        CountDownLatch arrived=new CountDownLatch(2),release=new CountDownLatch(1);
        BlockingQueue<Runnable> ui=new LinkedBlockingQueue<>();
        ExecutorService pool=Executors.newFixedThreadPool(2);
        try(MockWebServer web=new MockWebServer()){
            web.setDispatcher(new Dispatcher(){
                @Override public MockResponse dispatch(RecordedRequest req)throws InterruptedException{
                    arrived.countDown();
                    if(!release.await(5,TimeUnit.SECONDS))return new MockResponse().setResponseCode(500);
                    return req.getPath().startsWith("/api/offline?")?local:online;
                }
            });
            Station origin=station(web);
            Directory member=policy();
            Library.Season target=new Library.Season(files);
            SeasonCatalog.Read request=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                Collections.emptyMap(),ui::add);
            request.start(pool,(data,error)->fail("the departed shelf must not receive a result"));
            try{
                assertTrue("both requests must start before either response",arrived.await(4,TimeUnit.SECONDS));
                assertTrue(request.matches(origin,member,target));
                assertFalse(request.matches(station(web),member,target));
                assertFalse(request.matches(origin,policy(),target));
                assertFalse(request.matches(origin,member,target.copy()));
                request.listen((data,error)->{
                    assertNull(error);
                    assertEquals(150,data.numbered);
                    assertEquals(-1,data.index("e4"));
                    assertFalse(data.partial);
                });
            }finally{release.countDown();}
            Runnable notify=ui.poll(5,TimeUnit.SECONDS);
            assertNotNull(notify);
            notify.run();
            assertFalse(request.matches(origin,member,target));
            assertTrue(ui.isEmpty());
            assertEquals(2,web.getRequestCount());
        }finally{pool.shutdownNow();}
    }
    @Test public void cancelledDetailDropsQueuedDeliveryAndNeverStartsUnsubmittedCalls()throws Exception{
        Queue<Runnable> tasks=new ArrayDeque<>(),ui=new ArrayDeque<>();
        try(MockWebServer web=new MockWebServer()){
            Station origin=station(web);
            Directory member=policy();
            Library.Season target=new Library.Season(disk(1));
            SeasonCatalog.Read.Result wrong=(data,error)->fail("cancelled visit");
            SeasonCatalog.Read first=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                Collections.emptyMap(),ui::add);
            first.start(tasks::add,wrong);
            first.cancel();
            while(!tasks.isEmpty())tasks.remove().run();
            assertTrue(ui.isEmpty());
            assertEquals(0,web.getRequestCount());
            SeasonCatalog.Read second=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                Collections.emptyMap(),ui::add);
            web.enqueue(local(disk(1)));web.enqueue(ok(catalog(2)));
            second.start(Runnable::run,wrong);
            target.lastPlayed=6;
            assertFalse(second.matches(origin,member,target));
            second.cancel();
            ui.remove().run();
            assertTrue(ui.isEmpty());
        }
    }
    @Test public void noPermissionOrIdentityFallbackWhenTheLocalResponseArrivesFirst()throws Exception{
        try(MockWebServer web=new MockWebServer()){
            Station origin=station(web);
            Directory member=policy();
            Library.Season target=new Library.Season(disk(1));
            for(MockResponse rejection:Arrays.asList(new MockResponse().setResponseCode(403),
                    ok(catalog(2).put("season",2)))){
                web.enqueue(local(disk(1)));web.enqueue(rejection);
                SeasonCatalog.Read read=new SeasonCatalog.Read(origin,member,Library.Show.online(target),target,
                    Collections.emptyMap(),Runnable::run);
                List<Exception> errors=new ArrayList<>();
                read.start(Runnable::run,(detail,error)->{assertNull(detail);errors.add(error);});
                assertEquals(1,errors.size());
                assertTrue(errors.get(0) instanceof IOException);
            }
        }
    }

    @Test public void aSlowSourceCanCompleteInTheBackgroundForLocalEntries()throws Exception{
        JSONObject files=disk(1),catalog=catalog(2);
        MockResponse local=local(files);
        BlockingQueue<Runnable> ui=new LinkedBlockingQueue<>();
        ExecutorService pool=Executors.newFixedThreadPool(3);
        try(MockWebServer web=new MockWebServer()){
            web.setDispatcher(new Dispatcher(){
                @Override public MockResponse dispatch(RecordedRequest req){
                    if(req.getPath().startsWith("/api/offline?"))return local;
                    return ok(catalog).setHeadersDelay(3400,TimeUnit.MILLISECONDS);
                }
            });
            Directory member=policy();
            Station site=station(web);
            for(boolean withFiles:new boolean[]{true,false}){
                Library.Season target=withFiles?new Library.Season(files):new Library.Season(files,true);
                SeasonCatalog.Read request=new SeasonCatalog.Read(site,member,Library.Show.online(target),target,
                    Collections.emptyMap(),ui::add);
                request.start(pool,(data,failure)->{
                    assertNull(failure);
                    assertFalse(data.partial);
                    assertEquals(2,data.numbered);
                });
            }
            for(int i=0;i<2;i++){
                Runnable ready=ui.poll(8,TimeUnit.SECONDS);
                assertNotNull(ready);
                ready.run();
            }
            assertEquals(3,web.getRequestCount());
        }finally{pool.shutdownNow();}
    }

    @Test public void localHistoryAndOnlineFavoriteUseTheSameOrderedDirectoryAndStableTickets()throws Exception{
        JSONObject row=disk(1).put("resume",mark("e1",3,8));
        Library.Season local=new Library.Season(row);
        Library.Season remote=policy().shows("red",new JSONArray().put(catalog(151))).get(0).latest();
        List<String> expected=new ArrayList<>();
        for(int i=1;i<=151;i++)if(i!=4)expected.add("e"+i);
        try(MockWebServer web=new MockWebServer()){
            Station station=station(web);
            for(Library.Season target:Arrays.asList(local,remote)){
                web.enqueue(local(row));web.enqueue(ok(catalog(151)));
                Library.Detail detail=load(station,policy(),target,local);
                assertEquals("/api/offline",web.takeRequest().getRequestUrl().encodedPath());
                assertEquals("/api/tv/detail",web.takeRequest().getRequestUrl().encodedPath());
                if(target==local)assertEquals(1,target.total);
                detail.apply(target,false);
                assertFalse(detail.partial||detail.retryable);
                assertEquals(target.online?151:1,target.total);
                assertEquals(151,target.knownTotal());
                assertEquals(151,target.catalogTotal);
                assertEquals(150,detail.numbered);
                assertEquals(4,detail.firstGap);
                assertEquals(0,detail.primary(target));
                assertEquals(3000,detail.episodes.get(0).resume());
                assertEquals(1,target.resumeNumber);
                List<String> actual=new ArrayList<>();
                for(Library.Episode e:detail.episodes)actual.add(e.id);
                assertEquals(expected,actual);
                for(int i=0;i<2;i++){
                    web.enqueue(ok(new JSONObject().put("local",i==0).put("url",i==0?
                        "/api/downloads/demo/episodes/0":"/api/tv/asset/episode.mp4")));
                    Directory.Video video=policy().play(station,target,detail.episodes.get(i));
                    assertEquals(i==0,video.local);
                    RecordedRequest request=web.takeRequest();
                    assertEquals("/api/tv/play",request.getPath());
                    JSONObject body=new JSONObject(request.getBody().readUtf8());
                    assertEquals("red",body.getString("source"));
                    assertEquals("101",body.getString("id"));
                    assertEquals("e"+(i+1),body.getString("episodeId"));
                }
            }
        }
    }
    @Test public void unavailableOrEmptyRemoteKeepsCheckedFilesWithoutInventingGapsOrTotals()throws Exception{
        JSONObject files=disk(1,3);
        Library.Season season=new Library.Season(files);
        try(MockWebServer web=new MockWebServer()){
            Station station=station(web);
            for(MockResponse outage:Arrays.asList(new MockResponse().setResponseCode(503),ok(catalog(0)))){
                web.enqueue(local(files));web.enqueue(outage);
                Library.Detail detail=load(station,policy(),season,season);
                detail.apply(season,false);
                assertTrue(detail.partial&&detail.retryable);
                assertEquals(0,detail.firstGap);
                assertEquals(0,detail.gap(season,0));
                assertEquals(0,season.catalogTotal);
                assertFalse(detail.episodes.get(0).online);
                assertEquals("/api/downloads/demo/episodes/0",detail.episodes.get(0).file);
            }
            web.enqueue(local(files));web.enqueue(ok(catalog(151)));
            Library.Detail fresh=load(station,policy(),season,season);
            assertFalse(fresh.partial);
            assertEquals(2,fresh.index("e3"));
        }
    }
    @Test public void noFallbackAfterDenialViewingLimitOrIdentityChange()throws Exception{
        JSONObject files=disk(1);
        Library.Season target=new Library.Season(files);
        try(MockWebServer web=new MockWebServer()){
            Station station=station(web);
            for(int status:new int[]{401,403}){
                web.enqueue(local(files));web.enqueue(new MockResponse().setResponseCode(status));
                assertEquals(status,assertThrows(Station.Denied.class,()->load(station,policy(),target,target)).code);
            }
            web.enqueue(local(files));web.enqueue(new MockResponse().setResponseCode(403)
                .setBody("{\"code\":\"WATCH_LIMIT\",\"reason\":\"daily\"}"));
            assertThrows(Station.Limit.class,()->load(station,policy(),target,target));
            for(JSONObject wrong:Arrays.asList(catalog(3).put("id","102"),catalog(3).put("source","blue"),
                    catalog(3).put("season",2),catalog(3).put("adult",true),catalog(3).put("hidden",true))){
                web.enqueue(local(files));web.enqueue(ok(wrong));
                assertThrows(IOException.class,()->load(station,policy(),target,target));
            }
            assertEquals(1,target.number);
            assertEquals(1,target.total);
        }
    }
    @Test public void localAndOnlineGrantsAreCheckedBeforeRequestingEitherCopy()throws Exception{
        JSONObject me=data.policy(),p=me.getJSONObject("permissions");
        p.put("local",false);
        Directory onlineOnly=new Directory(me,false);
        Library.Season local=new Library.Season(disk(1));
        Library.Season online=new Library.Season(disk(1),true);
        try(MockWebServer web=new MockWebServer()){
            Station station=station(web);
            assertThrows(Station.Denied.class,()->load(station,onlineOnly,local,local));
            web.enqueue(ok(catalog(2)));
            assertEquals(2,load(station,onlineOnly,online,local).numbered);
            assertEquals("/api/tv/detail",web.takeRequest().getRequestUrl().encodedPath());
            p.put("local",true).put("platforms",new JSONArray());
            Directory localOnly=new Directory(me,false);
            assertThrows(Station.Denied.class,()->load(station,localOnly,online,local));
            web.enqueue(local(disk(1)));
            Library.Detail localDetail=load(station,localOnly,local,local);
            assertFalse(localDetail.partial||localDetail.retryable||localDetail.episodes.get(0).online);
            assertEquals("/api/offline",web.takeRequest().getRequestUrl().encodedPath());
            assertEquals(2,web.getRequestCount());
        }
    }
    @Test public void withdrawnLocalEpisodesAndLongVideoKeepTheirOwnRoute()throws Exception{
        JSONObject files=disk(1,4).put("merged",new JSONObject().put("id","merged").put("file","/api/downloads/demo/file"));
        Library.Season local=new Library.Season(files);
        try(MockWebServer web=new MockWebServer()){
            web.enqueue(local(files));web.enqueue(ok(catalog(5)));
            Library.Detail result=load(station(web),policy(),local,local);
            assertEquals(5,result.numbered);
            assertEquals(6,result.episodes.size());
            assertTrue(result.episodes.get(0).online);
            assertFalse(result.episodes.get(3).online);
            assertEquals("e4",result.episodes.get(3).id);
            assertEquals("merged",result.episodes.get(5).id);
            assertFalse(result.episodes.get(5).online);
            assertEquals(-1,result.next(4));
        }
    }
    @Test public void conflictingOnlyEpisodeLeavesNoSelectableIndex()throws Exception{
        JSONObject files=disk(1),remote=catalog(1);
        remote.getJSONArray("episodes").getJSONObject(0).put("number",2);
        Library.Season season=new Library.Season(files);
        try(MockWebServer web=new MockWebServer()){
            web.enqueue(local(files));web.enqueue(ok(remote));
            Library.Detail full=load(station(web),policy(),season,season);
            assertTrue(full.episodes.isEmpty());
            assertEquals(-1,full.primary(season));
            assertEquals(-1,PlayerMenus.playingIndex(full,new Library.Detail(files).episodes.get(0)));
        }
    }
    @Test public void conflictingStableIdsAreNeverRoutedByNumber()throws Exception{
        JSONObject files=disk(1,2);
        Library.Season season=new Library.Season(files);
        try(MockWebServer web=new MockWebServer()){
            Station station=station(web);
            JSONObject moved=catalog(3);
            moved.getJSONArray("episodes").getJSONObject(0).put("id","third");
            moved.getJSONArray("episodes").getJSONObject(2).put("id","e1");
            web.enqueue(local(files));web.enqueue(ok(moved));
            Library.Detail result=load(station,policy(),season,season);
            assertEquals(-1,result.index("e1"));
            assertEquals(-1,result.primary(season));
            assertEquals(-1,result.next(result.index("e2")));
            JSONObject distinct=catalog(3);
            distinct.getJSONArray("episodes").getJSONObject(1).put("id","other");
            web.enqueue(local(files));web.enqueue(ok(distinct));
            result=load(station,policy(),season,season);
            assertTrue(result.ambiguous.contains(2));
            assertEquals(0,result.primary(season));
            assertEquals(-1,result.next(0));
            assertFalse(result.episodes.get(result.index("e2")).online);
            assertTrue(result.episodes.get(result.index("other")).online);
        }
    }
    @Test public void snapshotOnlyPropagatesVerifiedNewerProgressWithinOneSeason()throws Exception{
        Library.Season season=new Library.Season(disk(1).put("resume",mark("e1",3,10)));
        season.pinnedAt=123;
        season.absorb(new Library.Season(disk(1).put("total",151),true));
        assertEquals(1,season.total);
        assertEquals(1,season.ready);
        assertEquals(151,season.knownTotal());
        assertEquals(123,season.pinnedAt);
        Library.Season probe=season.copy();
        assertTrue(probe.validPosition()&&probe.resumable());
        probe.apply(mark("101",34,20).put("source","red").put("episodeId","e1"));
        assertTrue(probe.completed());
        assertEquals(3000,season.resumeMs);
        season.absorb(probe);
        assertFalse(season.resumable());
        assertEquals(34000,season.resumeMs);
        season.absorb(new Library.Season(disk(1).put("season",2).put("resume",mark("e1",8,25))));
        assertEquals(34000,season.resumeMs);
        season.apply(mark("101",50,30).put("source","red").put("episodeId","e1"));
        assertFalse(season.validPosition());
        assertFalse(season.completed());
    }
    @Test public void targetDecisionUsesExactProgressAndStartsTheNextEpisodeAtZero()throws Exception{
        JSONObject files=disk(1,2,3,5).put("resume",mark("e1",34,10));
        files.getJSONArray("episodes").getJSONObject(1).put("pos",8).put("dur",35).put("at",5);
        Library.Season season=new Library.Season(files);
        Library.Detail result=new Library.Detail(files);
        result.apply(season,false);
        assertEquals(1,result.primary(season));
        assertTrue(result.fromStart(season,1));
        assertFalse(result.fromStart(season,0));
        assertEquals(8000,result.episodes.get(1).resume());
        files.getJSONArray("episodes").getJSONObject(1).put("at",13);
        result=new Library.Detail(files);
        result.apply(season,false);
        assertEquals(1,result.primary(season));
        assertFalse(result.fromStart(season,1));
        assertEquals("e2",season.resumeId);
        assertEquals(8000,season.resumeMs);
    }
}
