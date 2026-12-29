package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class OnlineAnchorTest {
    private Library.Show show(String key){return new Library.Show(key,"同名");}
    private Directory.Page chart(Library.Show... rows){
        return new Directory.Page(Arrays.asList(rows),false,null,Collections.emptyMap());
    }
    @Test public void anchorFollowsStableKeyAcrossReorderAndFallsToNextOrPrevious(){
        Library.Show a=show("red\na"),b=show("red\nb"),c=show("red\nc"),d=show("red\nd");
        OnlineAnchor mark=new OnlineAnchor("r1",1,Arrays.asList(a,b,c),null);
        assertEquals(2,mark.position(Arrays.asList(a,c,b)));
        assertEquals(1,mark.position(Arrays.asList(a,c,d)));
        assertEquals(0,mark.position(Collections.singletonList(a)));
        assertEquals(0,mark.position(Collections.emptyList()));
    }
    @Test public void lateChartCanMoveTheSelectedCardWithoutChangingSeason(){
        Library.Show a=show("a"),b=show("b"),c=show("c"),d=show("d"),e=show("e");
        List<Library.Show> recommendations=Arrays.asList(a,b,c,d,e);
        OnlineLists.Lineup before=new OnlineLists.Lineup(recommendations,null);
        OnlineAnchor mark=new OnlineAnchor("p1",0,before.cards,before);
        OnlineLists.Lineup after=new OnlineLists.Lineup(recommendations,chart(e));
        assertEquals("c2",mark.home(after));
        assertEquals("p0",new OnlineAnchor("c1",1,before.cards,before).home(after));
        assertEquals("p0",mark.home(new OnlineLists.Lineup(Arrays.asList(a,d),chart(b))));
    }
    @Test public void missingMenusDoNotCreatePhantomTabsAndRefreshIdentifiesPlatform()throws Exception{
        JSONObject p=new JSONObject().put("platforms",new JSONArray().put(new JSONObject().put("id","red").put("name","红果短剧")));
        Directory member=new Directory(new JSONObject().put("permissions",p),false);
        JSONObject home=new JSONObject().put("classes",new JSONArray());
        OnlineCatalog basic=new OnlineCatalog(member,"red",home);
        assertTrue(basic.ranks.isEmpty());
        assertFalse(basic.browsable(chart(show("a"))));
        OnlineCatalog distinct=new OnlineCatalog(member,"red",home.put("supportsRecommend",true));
        assertTrue(distinct.browsable(chart(show("a"))));
        assertFalse(distinct.browsable(chart()));
        assertEquals("刷新红果",OnlineCatalog.refreshLabel("红果短剧",false));
        assertEquals("重试河马",OnlineCatalog.refreshLabel("河马剧场",true));
        assertEquals("刷新火龙",OnlineCatalog.refreshLabel("腾讯火龙漫剧",false));
    }
}
