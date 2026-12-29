package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import java.util.concurrent.Executor;
import java.nio.charset.StandardCharsets;
import org.json.*;
import org.junit.Test;
import okhttp3.*;
import okhttp3.mockwebserver.*;
import static org.junit.Assert.*;

public class ViewingTest {
    private static final class Harness implements Viewing.Ui,Viewing.Sender {
        long time;
        int denied;
        String reason;
        final Map<Runnable,Long> tasks=new LinkedHashMap<>();
        final List<JSONObject> calls=new ArrayList<>();
        final Viewing watch;
        JSONObject response;
        boolean disconnect;
        Harness(boolean limited)throws Exception{this(limited,Runnable::run);}
        Harness(boolean limited,Executor serial)throws Exception{
            watch=new Viewing(this,serial,this,limited,"hongguo","123","示例",true);
            response=policy(true,limited,null,null,"");
            watch.episode();
        }
        public long now(){return time;}
        public void post(Runnable task,long delay){tasks.put(task,time+delay);}
        public void cancel(Runnable task){tasks.remove(task);}
        public void stop(String text){reason=text;}
        public void denied(){denied++;}
        public JSONObject send(JSONObject data)throws Exception {
            calls.add(data);
            if(disconnect)throw new IOException("offline");
            return response;
        }
        void run(long duration){
            long end=time+duration;
            while(!tasks.isEmpty()){
                Map.Entry<Runnable,Long> next=Collections.min(tasks.entrySet(),Map.Entry.comparingByValue());
                if(next.getValue()>end)break;
                time=next.getValue();
                tasks.remove(next.getKey());next.getKey().run();
            }
            time=end;
        }
    }
    private static JSONObject policy(boolean allowed,boolean limited,Long left,Long until,String reason)throws Exception{
        return new JSONObject().put("allowed",allowed).put("limited",limited)
            .put("remainingMs",left==null?JSONObject.NULL:left).put("untilMs",until==null?JSONObject.NULL:until).put("reason",reason);
    }
    @Test public void onlyAdvertisedStationEnablesPulses()throws Exception{
        JSONObject p=new JSONObject().put("platforms",new JSONArray());
        JSONObject r=new JSONObject().put("permissions",p);
        Directory old=new Directory(r,false);
        assertFalse(old.viewing);assertFalse(old.limited);
        p.put("viewing",true).put("limited",true);
        Directory current=new Directory(r,false);
        assertTrue(current.viewing);assertTrue(current.limited);
        assertFalse(old.sameAs(current));
        p.put("limited",false);
        assertFalse(current.sameAs(new Directory(r,false)));
    }
    @Test public void aSeekWindowObservesTheDeadlineWithoutCountingAsWatchTime()throws Exception {
        Harness t=new Harness(true);
        t.response=policy(true,true,15000L,4000L,"");
        t.watch.running(true);t.run(1000);
        t.response=policy(true,true,14000L,3000L,"");
        t.watch.running(false);t.run(300);
        assertTrue(t.watch.preview(true));
        t.run(2699);
        assertNull(t.reason);
        t.run(1);
        assertEquals(Viewing.WINDOW,t.reason);
        assertEquals(2,t.calls.size());
        assertEquals(1000,t.calls.get(1).getLong("elapsedMs"));
        assertFalse(t.watch.preview(true));
        Harness paused=new Harness(true);
        paused.response=policy(true,true,15000L,4000L,"");
        paused.watch.running(true);paused.run(0);
        paused.watch.running(false);paused.run(0);
        assertTrue(paused.watch.preview(true));
        assertTrue(paused.watch.preview(false));
        paused.run(5000);
        assertNull(paused.reason);
        assertFalse(paused.watch.preview(true));
        assertEquals(Viewing.WINDOW,paused.reason);
    }
    @Test public void cumulativeActualTimeExcludesPauseAndChangesSessionPerEpisode()throws Exception {
        Harness t=new Harness(false);
        t.run(14000);assertTrue(t.calls.isEmpty());
        t.watch.running(true);t.run(5000);t.watch.running(true);t.run(275);
        t.watch.running(false);t.watch.running(false);t.run(42000);
        t.watch.running(true);t.run(1000);t.watch.episode();
        t.watch.running(true);t.run(25);t.watch.close();t.run(50000);
        long[] times={0,5000,5275,5275,6275,0,25};
        assertEquals(times.length,t.calls.size());
        for(int i=0;i<times.length;i++){
            JSONObject r=t.calls.get(i);
            assertEquals(times[i],r.getLong("elapsedMs"));
            assertEquals(i<5?i+1:i-4,r.getLong("seq"));
            assertEquals(i!=2&&i!=4&&i!=6,r.getBoolean("active"));
            assertEquals("示例",r.getString("title"));assertTrue(r.getBoolean("adult"));
            UUID.fromString(r.getString("session"));
        }
        assertEquals(t.calls.get(0).getString("session"),t.calls.get(4).getString("session"));
        assertNotEquals(t.calls.get(0).getString("session"),t.calls.get(5).getString("session"));
        assertTrue(t.tasks.isEmpty());assertNull(t.reason);
    }
    @Test public void shortDailyBalanceStopsEvenIfTheNextPulseOrMediaRequestHasNotArrived()throws Exception {
        Harness t=new Harness(true);t.response=policy(true,true,1100L,1100L,"");
        t.watch.running(true);t.run(1099);assertNull(t.reason);t.run(1);
        assertEquals(Viewing.DAILY,t.reason);assertTrue(t.watch.blocked());
        t.watch.episode();t.watch.running(true);t.run(8000);
        assertEquals(2,t.calls.size());assertEquals(1100,t.calls.get(1).getLong("elapsedMs"));
        assertFalse(t.calls.get(1).getBoolean("active"));assertEquals(0,t.denied);
    }
    @Test public void movingIntoNextDayUsesTheServerBalanceAndStopsAtWindowBoundary()throws Exception{
        Harness t=new Harness(true);
        t.response=policy(true,true,2000L,null,"");
        t.watch.running(true);t.run(4999);
        // 首轮核对后服务端跨日刷新余量，但当前观看时段只剩 3 秒。
        t.response=policy(true,true,60000L,3000L,"");
        t.run(3000);assertNull(t.reason);t.run(1);
        assertEquals(Viewing.WINDOW,t.reason);
        assertEquals(8000,t.calls.get(2).getLong("elapsedMs"));
    }
    @Test public void pausedTimeDoesNotSpendDailyBalanceOrExtendWindow()throws Exception{
        Harness t=new Harness(true);t.response=policy(true,true,3200L,3200L,"");
        t.watch.running(true);t.run(1700);
        t.response=policy(true,true,1500L,1500L,"");
        t.watch.running(false);t.run(60000);assertNull(t.reason);
        t.watch.running(true);t.run(1499);assertNull(t.reason);t.run(1);
        assertEquals(Viewing.DAILY,t.reason);
        Harness w=new Harness(true);w.response=policy(true,true,null,2200L,"");
        w.watch.running(true);w.run(1000);w.response=policy(true,true,null,1200L,"");
        w.watch.running(false);w.run(1800);w.watch.running(true);
        assertEquals(Viewing.WINDOW,w.reason);
    }
    @Test public void delayedOrFailedPolicyStopsLimitedProfilesButNeverLogsThemOut()throws Exception{
        List<Runnable> delayed=new ArrayList<>();
        Harness t=new Harness(true,delayed::add);
        t.watch.running(true);t.run(3900);t.watch.episode();t.watch.running(true);t.run(100);
        assertEquals(Viewing.UNAVAILABLE,t.reason);
        for(Runnable event:delayed)event.run();
        t.run(5000);assertTrue(t.watch.blocked());assertEquals(0,t.denied);
        Harness q=new Harness(true);q.disconnect=true;q.watch.running(true);q.run(1);
        assertEquals(Viewing.UNAVAILABLE,q.reason);
        Harness malformed=new Harness(true);malformed.response=new JSONObject().put("allowed",true);
        malformed.watch.running(true);malformed.run(1);
        assertEquals(Viewing.UNAVAILABLE,malformed.reason);
        Harness unbound=new Harness(false);unbound.disconnect=true;
        unbound.watch.running(true);unbound.run(7100);assertNull(unbound.reason);
        unbound.disconnect=false;unbound.response=policy(false,true,0L,0L,"daily");
        unbound.run(3000);assertEquals(Viewing.DAILY,unbound.reason);
    }
    @Test public void viewingHeaderAnd403DoNotConflateAccountRevocationAndViewingLimits()throws Exception{
        try(MockWebServer site=new MockWebServer();MockWebServer other=new MockWebServer()){
            site.start();other.start();
            Station s=new Station(site.url("/").toString(),"","tv-test",true);
            for(String path:new String[]{"/health","/api/tv/me","/api/tv/asset/example.ts",Viewing.PATH}){
                site.enqueue(new MockResponse().setBody("{}"));
                if(path.equals(Viewing.PATH))s.call("POST",path,new JSONObject());
                else s.json(path);
                assertEquals("1",site.takeRequest().getHeader("X-Aikan-Viewing"));
            }
            String denied=new JSONObject().put("code","PROTECTED").put("error",Viewing.DAILY).toString();
            site.enqueue(new MockResponse().setResponseCode(403).setBody(denied));
            assertEquals(Viewing.DAILY,assertThrows(Station.Limit.class,()->s.call("POST","/api/me/play-sessions",new JSONObject())).getMessage());
            List<String> result=new ArrayList<>();
            site.enqueue(new MockResponse().setResponseCode(403).setBody(denied));
            Request media=new Request.Builder().url(site.url("/api/tv/asset/clip.mp4")).build();
            try(Response r=s.playback(result::add).newCall(media).execute()){
                assertEquals(403,r.code());
                assertEquals(denied,r.body().string());
                assertEquals(Collections.singletonList(Viewing.DAILY),result);
            }
            String window=new JSONObject().put("code","WATCH_LIMIT").put("reason","window").toString();
            assertEquals(Viewing.WINDOW,Station.limitMessage(window.getBytes(StandardCharsets.UTF_8)));
            site.enqueue(new MockResponse().setResponseCode(403).setBody("{\"code\":\"PROTECTED\"}"));
            assertThrows(Station.Denied.class,()->s.json("/api/tv/me"));
            Request external=new Request.Builder().url(other.url("/api/tv/play")).build();
            assertThrows(IOException.class,()->s.http.newCall(external).execute());
            assertEquals(0,other.getRequestCount());
        }
    }
}
