package cn.aikanduanju.tv;

import org.junit.Test;
import org.json.*;
import static org.junit.Assert.*;
import java.util.*;

public class TelevisionTest {
    @Test public void neverSendCredentialsOffSite() throws Exception {
        Station station = new Station("https://[::1]:443/", "", "");
        assertTrue(station.accepts("https://[::1]/api/downloads/abc/episodes/1"));
        assertTrue(station.accepts("https://[::1]/health"));
        for (String url : new String[]{"https://[::1]:499/api/other", "http://[::1]/api/offline",
                "https://user@[::1]/api/other", "https://example.org/api", "file:///sdcard/film",
                "https://[::1]/evil", "https://[::1]/api/downloads/../../private"}) {
            assertFalse(url, station.accepts(url));
        }
        for (String base : new String[]{"https://user@example.org", "http://x/?token=a",
                "http://x/foo", "file:///sdcard", "https://x#info", "https://x\\evil"}) {
            assertThrows(IllegalArgumentException.class, () -> new Station(base, "", ""));
        }
    }

    JSONObject season(String id,int number,int ready,boolean adult) throws JSONException {
        return new JSONObject().put("seriesId",id).put("source","s").put("groupId","group")
            .put("title","测试剧").put("season",number).put("ready",ready).put("adult",adult);
    }
    @Test public void onlyVisibleDownloadedEntriesWithDistinctIdentity() throws Exception {
        JSONArray rows = new JSONArray().put(season("s2",2,20,false)).put(season("s1",1,20,false))
            .put(season("s2",2,20,false)).put(season("s3",3,1,true)).put(season("s4",4,0,false))
            .put(season("s1",1,15,false).put("source","t"));
        List<Library.Show> shows = Library.group(rows);
        assertEquals(2, shows.size());
        assertEquals(2, shows.get(0).seasons.size());
        assertEquals("s1", shows.get(0).latest().id);
        assertEquals(40, shows.get(0).count());
        JSONObject resume = new JSONObject().put("at",20).put("pos",10).put("id","id20");
        rows.getJSONObject(0).put("resume",resume);
        assertEquals("s2", Library.group(rows).get(0).latest().id);
    }
    @Test public void episodeIdentityAndNoSilentGapJump() throws Exception {
        JSONObject s=season("s1",1,2,false);
        JSONArray rows=new JSONArray();
        for (int n=1; n<=1000; n++) {
            if(n==148)continue;
            rows.put(new JSONObject().put("id","ep"+n).put("number",n).put("status","ready")
                .put("file","/api/downloads/dl-t-123456/episodes/"+(n-1)));
        }
        rows.put(new JSONObject().put("id","abc").put("number",1001).put("status","cleaned").put("file","/api/other"));
        s.put("episodes",rows);
        Library.Detail detail=new Library.Detail(s);
        assertEquals(999,detail.episodes.size());
        assertEquals(147,detail.index("ep149"));
        assertEquals(-1,detail.index("ep148"));
        assertEquals(-1,detail.next(146));
        assertEquals(148,detail.next(147));
        assertEquals(-1,detail.next(998));
        assertEquals(998,Remote.move(997,1,999));
        assertEquals(998,Remote.move(998,1,999));
        assertEquals(0,Remote.move(0,-1,999));
        assertEquals(998,Remote.page(978,1,999,30));
        assertEquals(0,Remote.page(0,-1,999,30));
        s.put("orderPending",true);
        assertEquals(-1,new Library.Detail(s).next(0));
    }
    @Test public void remotePreviewCommitsOnlyOnKeyUpAndNeverPassesEnd() {
        PlayerSeek state=new PlayerSeek();
        assertFalse(state.pending());
        state.start(10000,100000,1,0,true);
        assertEquals(10000,state.preview(0));
        assertEquals(15000,state.preview(1300));
        assertEquals(30000,state.release(4300));
        assertEquals(-1,state.release(4300));
        state.start(2000,100000,-1,5000,true);
        assertEquals(0,state.preview(6300));
        state.cancel();
        assertEquals(-1,state.release(6300));
        state.start(97000,100000,1,7000,true);
        assertEquals(99900,state.release(8300));
    }
    @Test public void elapsedOnlyWhileActuallyPlaying() {
        Remote.Clock c=new Remote.Clock();
        c.running(true,1000); c.running(false,11000);
        assertEquals(10000,c.elapsed(60000));
        assertFalse(c.reportable(60000));
        c.running(true,70000); c.running(true,70200);
        assertTrue(c.reportable(70210));
        assertEquals(10210,c.elapsed(70210));
    }

    @Test public void sparseShelfMapsResumeByIdNotPosition() throws Exception {
        JSONObject row=season("s1",1,3,false).put("updatedAt",9000)
            .put("contentUpdatedAt",1800).put("downloadedAt",7200).put("addedAt",600)
            .put("resume",new JSONObject().put("id","ep149").put("at",10).put("pos",15).put("dur",60))
            .put("episodes",new JSONArray().put(new JSONArray().put("ep1").put(1))
                .put(new JSONArray().put("ep149").put(149)));
        Library.Season season=new Library.Season(row);
        assertEquals(149,season.resumeNumber);
        assertEquals(0.25,season.ratio,0.0001);
        assertEquals(7200,season.updated);
        row.getJSONObject("resume").put("id","ep148");
        assertEquals(0,new Library.Season(row).resumeNumber);
    }

    @Test public void foreignOrAmbiguousEntriesFailClosed() throws Exception {
        JSONObject row=season("s1",1,3,false);
        JSONArray rows=new JSONArray();
        for(int n=1;n<5;n++)rows.put(new JSONObject().put("number",n).put("status","ready")
            .put("file",n==4?"https://elsewhere.invalid/c.mp4":"/api/downloads/dl-test-123456/episodes/"+n)
            .put("id",n<3?"conflict":"ep"+n));
        Library.Detail detail=new Library.Detail(row.put("episodes",rows));
        assertEquals(1,detail.episodes.size());
        assertEquals(3,detail.episodes.get(0).number);
    }
}
