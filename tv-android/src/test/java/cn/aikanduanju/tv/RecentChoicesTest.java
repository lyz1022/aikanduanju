package cn.aikanduanju.tv;

import org.json.*;
import org.junit.Test;
import java.util.*;
import static org.junit.Assert.*;

public class RecentChoicesTest {
    private Directory profile(long actor,boolean reveal)throws Exception{
        JSONArray sources=new JSONArray().put(new JSONObject().put("id","r").put("name","红"))
            .put(new JSONObject().put("id","b").put("name","蓝"));
        return new Directory(new JSONObject().put("user",new JSONObject().put("id",actor).put("username","同名"))
            .put("permissions",new JSONObject().put("local",true).put("adult",true).put("platforms",sources)),reveal);
    }
    private RecentChoices open(JSONObject data,String site,long actor,String id)throws Exception{
        return new RecentChoices(data,site,profile(actor,false),id,()->{});
    }
    @Test public void historyIsBoundToTheMemberAndSearchScope()throws Exception{
        JSONObject book=new JSONObject();
        RecentChoices me=open(book,"one",-2,"member-a");
        me.searched("r","风");me.searched("b","雪");me.searched("","WY");me.tag("都市");
        JSONObject saved=new JSONObject(book.toString());
        assertFalse(saved.toString().contains("同名"));
        assertTrue(open(saved,"one",-2,"member-b").searches("r").isEmpty());
        assertTrue(open(saved,"one",-3,"member-a").searches("r").isEmpty());
        assertTrue(open(saved,"two",-2,"member-a").searches("r").isEmpty());
        RecentChoices again=open(saved,"one",-2,"member-a");
        assertEquals(Arrays.asList("风"),again.searches("r"));
        again.clearSearches("r");
        assertTrue(again.searches("r").isEmpty());
        assertEquals(Arrays.asList("雪"),again.searches("b"));
        assertEquals(Arrays.asList("WY"),again.searches(""));
        assertEquals(Arrays.asList("都市","青春"),again.orderedTags(Arrays.asList("青春","都市")));
    }
    @Test public void unconfirmedIdentityAndRatedSessionsNeverReadOrWriteOrdinarySearches()throws Exception{
        JSONObject book=new JSONObject();
        RecentChoices regular=open(book,"one",-2,"a");
        regular.searched("r","普通");
        regular.searched("unknown","拒绝");
        for(RecentChoices other:Arrays.asList(open(book,"one",0,""),open(book,"one",-2,""),
                new RecentChoices(book,"one",profile(-2,true),"a",()->fail("no save")))){
            assertTrue(other.searches("r").isEmpty());
            other.searched("r","拒绝");other.tag("拒绝");other.clearSearches("r");
        }
        assertFalse(book.toString().contains("拒绝"));
        assertEquals(Arrays.asList("普通"),regular.searches("r"));
    }
    @Test public void deduplicateAndPromoteOnlyVisibleTags()throws Exception{
        RecentChoices me=open(new JSONObject(),"one",-2,"a");
        for(String q:Arrays.asList("0","1","2","3","4","5","6","7"," 3 ","我","X","x"," ","\n"))me.searched("r",q);
        assertEquals(Arrays.asList("x","我","3","7","6","5"),me.searches("r"));
        for(String t:Arrays.asList("穿越","古装","异界","修仙","奇幻","古装"))me.tag(t);
        List<String> now=Arrays.asList("青春","修仙","古装","穿越","奇幻");
        assertEquals(Arrays.asList("古装","奇幻","修仙","青春","穿越"),me.orderedTags(now));
        assertEquals("青春",now.get(0));
    }
    @Test public void explicitFirstSeasonSurvivesButFallbackIsNotADisplayLabel()throws Exception{
        Directory d=profile(-2,false);
        List<Library.Show> shows=d.shows("r",new JSONArray()
            .put(new JSONObject().put("id","x").put("title","普通"))
            .put(new JSONObject().put("id","y").put("title","普通").put("season",1)));
        assertFalse(shows.get(0).latest().seasonKnown);
        assertTrue(shows.get(1).latest().seasonKnown);
        assertEquals(1,shows.get(0).latest().number);
        for(Object broken:new Object[]{1.8,0,-1,"7.2","第九季","2147483648",Long.MAX_VALUE})
            assertFalse(new Library.Season(new JSONObject().put("season",broken)).seasonKnown);
        Library.Season first=shows.get(0).latest();
        first.identify(new JSONObject().put("season","12"));
        first.identify(new JSONObject().put("season",0));
        assertTrue(first.seasonKnown);assertEquals(12,first.number);
    }
}
