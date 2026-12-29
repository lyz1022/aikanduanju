package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.Library.*;

public class EndActionsTest {
    private Season season(String id,int number)throws Exception{
        return new Season(new JSONObject().put("source","red").put("seriesId",id).put("season",number)
            .put("title","同名剧").put("total",2).put("seriesKey","verified").put("tags",new JSONArray().put("仙侠")),true);
    }
    private Detail end(int... numbers)throws Exception{
        JSONArray episodes=new JSONArray();
        for(int number:numbers)episodes.put(new JSONObject().put("id","e"+number).put("number",number).put("available",true));
        Detail result=new Detail(new JSONObject().put("episodes",episodes),true);
        result.seasonComplete=true;result.nextSeasonId="second";
        return result;
    }
    @Test public void autoplayOnlyAdvancesToAVerifiedNeighbour()throws Exception{
        assertTrue(EndActions.autoplay(true,end(1,2).next(0),true,false,false));
        assertFalse(EndActions.autoplay(true,end(1,3).next(0),true,false,false));
        assertFalse(EndActions.autoplay(true,end(1,2).next(1),true,false,false));
        assertFalse(EndActions.autoplay(false,1,true,false,false));
    }
    @Test public void pauseDrawerAndSleepTimerEachPreventAutomaticAdvance(){
        assertFalse(EndActions.autoplay(true,1,false,false,false));
        assertFalse(EndActions.autoplay(true,1,true,true,false));
        assertFalse(EndActions.autoplay(true,1,true,false,true));
        assertTrue(EndActions.autoplay(true,1,true,false,false));
    }
    @Test public void onlyTheExactAdjacentPlayableSeasonCanBeConfirmed()throws Exception{
        Season current=season("one",1),next=season("second",2);
        Detail data=end(1,2);
        List<Season> known=Arrays.asList(current,next);
        assertNull(EndActions.nextSeason(current,data,1,known));
        data.related.add(next);
        assertSame(next,EndActions.nextSeason(current,data,1,known));
        assertNull(EndActions.nextSeason(current,data,0,known));
        assertNull(EndActions.nextSeason(current,data,1,Arrays.asList(next,season("alternate",2))));
        data.nextSeasonId="";
        assertNull(EndActions.nextSeason(current,data,1,known));
        data.nextSeasonId="second";data.seasonComplete=false;
        assertNull(EndActions.nextSeason(current,data,1,known));
        data.seasonComplete=true;next.number=3;
        assertNull(EndActions.nextSeason(current,data,1,known));
        next.number=2;next.seriesKey="other";
        assertNull(EndActions.nextSeason(current,data,1,known));
        next.seriesKey="verified";current.seasonKnown=false;
        assertNull(EndActions.nextSeason(current,data,1,known));
    }
    @Test public void noSeasonInferenceFromNumberingPartialCataloguesOrUnreleasedTails()throws Exception{
        Season current=season("first",1);
        Detail data=end(1,2);
        data.seasonComplete=false;
        assertFalse(EndActions.seasonEnd(current,data,1));
        data.seasonComplete=true;data.seriesComplete=true;
        assertFalse(EndActions.seriesEnd(current,data,1));
        data.nextSeasonId="";
        assertTrue(EndActions.seriesEnd(current,data,1));
        assertFalse(EndActions.seriesEnd(current,data,0));
        assertFalse(EndActions.seasonEnd(current,end(1,3),1));
        assertFalse(EndActions.seasonEnd(current,end(1,2,2),2));
        assertFalse(EndActions.seasonEnd(current,end(1),0));
        assertFalse(EndActions.seasonEnd(current,new Detail(current,null,data,true),1));
    }
    private Show local(String id,String tag,boolean mature)throws Exception{
        Season s=new Season(new JSONObject().put("source","red").put("seriesId",id).put("ready",2)
            .put("adult",mature).put("title","同名剧").put("tags",new JSONArray().put(tag)));
        Show result=new Show(s.key(),s.title);result.seasons.add(s);return result;
    }
    @Test public void similarRequiresARealTagAndExcludesTheSameSeriesAndMatureItems()throws Exception{
        Season current=season("one",1);
        Show origin=Show.online(current),same=local("one","仙侠",false),series=local("other","仙侠",false);
        series.latest().seriesKey=current.seriesKey;
        Show hidden=local("blocked","仙侠",true),wrong=local("mismatch","仙",false),eligible=local("match","仙侠",false);
        List<Show> items=Arrays.asList(same,series,hidden,wrong,eligible,eligible);
        assertEquals(Collections.singletonList(eligible),EndActions.similar(origin,current,items));
        assertTrue(EndActions.similar(origin,current,items.subList(0,4)).isEmpty());
        assertEquals(0,current.lastPlayed);
        assertEquals(0,eligible.latest().lastPlayed);
    }
}
