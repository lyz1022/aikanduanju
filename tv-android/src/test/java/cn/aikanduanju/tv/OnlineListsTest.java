package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class OnlineListsTest {
    @Test public void portraitWindowsExcludeHeroAndScrollOneItemAcrossEveryEdge(){
        OnlineLists.PosterRow row=new OnlineLists.PosterRow();
        assertEquals(1,OnlineLists.PosterRow.first(0));
        assertEquals(1,OnlineLists.PosterRow.first(7));
        assertEquals(8,OnlineLists.PosterRow.first(8));
        assertEquals(15,OnlineLists.PosterRow.first(16));
        for(int i=1;i<16;i++){
            assertEquals(i+1,row.move(i,1,false,17));
            assertEquals(i,row.move(i+1,-1,false,17));
        }
        assertEquals(1,row.move(1,-1,false,17));
        assertEquals(16,row.move(16,1,false,17));
    }
    @Test public void verticalPosterMovesRememberTheColumnOnlyUntilALateralMove(){
        OnlineLists.PosterRow row=new OnlineLists.PosterRow();
        assertEquals(13,row.move(6,1,true,17));
        assertEquals(16,row.move(13,1,true,17));
        assertEquals(13,row.move(16,-1,true,17));
        assertEquals(6,row.move(13,-1,true,17));
        assertEquals(16,row.move(13,1,true,17));
        assertEquals(15,row.move(16,-1,false,17));
        assertEquals(8,row.move(15,-1,true,17));
        assertEquals(16,row.move(14,1,true,17));
        row.reset();
        assertEquals(9,row.move(16,-1,true,17));
    }
    @Test public void recommendationRefreshRestoresTheSeriesAcrossPosterWindows()throws Exception{
        List<Library.Show> shows=new ArrayList<>();
        for(int i=1;i<=15;i++)shows.add(show(String.valueOf(i),"都市"));
        OnlineLists.Lineup before=new OnlineLists.Lineup(shows,null);
        OnlineAnchor saved=new OnlineAnchor("c8",8,before.cards,before);
        Collections.swap(shows,10,11);
        assertEquals("c7",saved.home(new OnlineLists.Lineup(shows,null)));
        assertEquals("p0",saved.home(new OnlineLists.Lineup(shows,page(false,shows.get(10)))));
    }
    @Test public void searchButtonsDistinguishInPageScreensFromPageChanges(){
        assertEquals("上一页",OnlineLists.searchTurnLabel(0,18,6,-1));
        assertEquals("下一屏",OnlineLists.searchTurnLabel(0,18,6,1));
        assertEquals("上一屏",OnlineLists.searchTurnLabel(6,18,6,-1));
        assertEquals("下一屏",OnlineLists.searchTurnLabel(6,18,6,1));
        assertEquals("下一页",OnlineLists.searchTurnLabel(12,18,6,1));
        assertEquals("下一屏",OnlineLists.searchTurnLabel(12,19,6,1));
        assertEquals("上一屏",OnlineLists.searchTurnLabel(18,19,6,-1));
        assertEquals("下一页",OnlineLists.searchTurnLabel(0,5,6,1));
    }
    @Test public void emptySearchKeepsTheDirectionAndOnlyOffersReachablePages(){
        assertEquals(1,OnlineLists.emptySearchDirection(2,true,false));
        assertEquals(-1,OnlineLists.emptySearchDirection(2,true,true));
        assertEquals(1,OnlineLists.emptySearchDirection(1,true,true));
        assertEquals(-1,OnlineLists.emptySearchDirection(3,false,false));
        assertEquals(0,OnlineLists.emptySearchDirection(1,false,false));
    }

    private Library.Show show(String id,String tag)throws Exception{
        Library.Show show=new Library.Show("red\n"+id,"同名剧");
        JSONObject entry=new JSONObject().put("source","red").put("seriesId",id).put("title","同名剧")
            .put("tags",new JSONArray().put(tag));
        show.seasons.add(new Library.Season(entry,true));
        return show;
    }
    private Directory.Page page(boolean more,Library.Show... shows){
        Map<String,Integer> ranks=new HashMap<>();
        for(Library.Show show:shows)ranks.put(show.key,Integer.parseInt(show.latest().id));
        return new Directory.Page(Arrays.asList(shows),more,null,ranks);
    }
    @Test public void singleRecommendationFillsTheSpaceOnlyWhenThereIsNoSidebar()throws Exception{
        Library.Show one=show("1","古装"),two=show("2","都市");
        assertTrue(new OnlineLists.Lineup(Collections.singletonList(one),null).single());
        assertTrue(new OnlineLists.Lineup(Collections.singletonList(one),page(false)).single());
        assertFalse(new OnlineLists.Lineup(Collections.emptyList(),null).single());
        assertFalse(new OnlineLists.Lineup(Arrays.asList(one,two),null).single());
        assertFalse(new OnlineLists.Lineup(Collections.singletonList(one),page(false,two)).single());
    }
    @Test public void searchSuggestionsRequirePublicRankedRowsFromThisSourceAndDeduplicateOnlyTheTerms()throws Exception{
        Library.Show first=show("1","古装"),sameTitle=show("2","都市"),other=show("3","都市");
        Library.Show mature=new Library.Show("red\n4","不可推荐");
        mature.seasons.add(new Library.Season(new JSONObject().put("source","red").put("seriesId","4")
            .put("adult",true).put("title",mature.title),true));
        Directory.Page firstPage=page(true,first,mature,sameTitle);
        List<Library.Show> allowed=OnlineLists.popular("red",firstPage);
        assertEquals(Arrays.asList(first,sameTitle),allowed);
        assertEquals(Collections.singletonList("同名剧"),OnlineLists.keywords(allowed,6));
        assertTrue(OnlineLists.keywords(allowed,0).isEmpty());
        assertTrue(OnlineLists.keywords(Collections.singletonList(mature),6).isEmpty());
        assertTrue(OnlineLists.popular("other",firstPage).isEmpty());
        Directory.Page mixed=new Directory.Page(Arrays.asList(first,other),false,null,Collections.singletonMap(other.key,14));
        assertEquals(Collections.singletonList(other),OnlineLists.popular("red",mixed));
        assertTrue(OnlineLists.publicResults(allowed));
        assertFalse(OnlineLists.publicResults(firstPage.rows));
        assertFalse(OnlineLists.publicResults(Collections.emptyList()));
    }
    @Test public void picksKeepTrueChartOrderAndDistinctSourceIdentities()throws Exception{
        Library.Show one=show("1","仙侠"),two=show("2","家庭"),three=show("3","古装"),four=show("4","都市"),five=show("5","青春");
        List<Library.Show> data=Arrays.asList(one,two,three,four,five);
        OnlineLists.Lineup line=new OnlineLists.Lineup(data,page(false,two,one,three));
        assertTrue(line.chart);
        assertEquals(Arrays.asList(two,one,three),line.side);
        assertEquals(2,line.rank(two));
        assertEquals(1,line.rank(one));
        assertEquals(Arrays.asList(four,five),line.cards);
        assertEquals("p0",line.target(two.key));
        assertEquals(five.key,line.keyAt("c1"));
        assertEquals("hero",line.target(four.key));
        OnlineLists.Lineup plain=new OnlineLists.Lineup(data,null);
        assertFalse(plain.chart);
        assertEquals(0,plain.rank(two));
        assertEquals(Arrays.asList(one,five),plain.cards);
        assertEquals(Arrays.asList(two,three,four),plain.side);
        assertTrue(new OnlineLists.Lineup(Collections.singletonList(one),null).side.isEmpty());
    }
    @Test public void mixedRankCoverageNeverTurnsRowOrderIntoRank()throws Exception{
        Library.Show a=show("3","都市"),b=show("7","家庭");
        Directory.Page data=new Directory.Page(Arrays.asList(a,b),false,null,Collections.singletonMap(b.key,19));
        OnlineLists.Lineup lineup=new OnlineLists.Lineup(data.rows,data);
        assertEquals(0,lineup.rank(a));
        assertEquals(19,lineup.rank(b));
        OnlineLists.Chart chart=new OnlineLists.Chart();
        chart.accept(1,data);
        chart.choose("都市",0);
        assertEquals(0,chart.rank(data,a));
        chart.choose("家庭",0);
        assertEquals(19,chart.rank(data,b));
    }
    @Test public void rangeReportsOnlyTheVisibleWindowWithinTheLoadedList(){
        assertEquals("1–5 / 17 部",OnlineLists.range(0,17,5));
        assertEquals("16–17 / 17 部",OnlineLists.range(15,17,5));
        assertEquals("16 / 16 部",OnlineLists.range(15,16,5));
    }
    @Test public void filterRequiresWholeChartAndKeepsRanksAndUnfilteredFocus()throws Exception{
        Library.Show a=show("3","古装"),b=show("4","家庭"),c=show("6","古装"),d=show("9","古装");
        Directory.Page first=page(true,a,b),last=page(false,c,d);
        OnlineLists.Chart chart=new OnlineLists.Chart();
        chart.accept(2,last);
        assertTrue(chart.tags.isEmpty());
        chart.accept(1,first);
        assertEquals(Arrays.asList("古装","家庭"),chart.tags);
        assertEquals(0,chart.choose("古装",1));
        assertEquals(Arrays.asList(a,c,d),chart.rows(last));
        assertEquals(3,chart.rank(last,a));
        assertEquals(6,chart.rank(last,c));
        assertEquals(9,chart.rank(last,d));
        assertEquals(0,chart.choose("家庭",0));
        assertEquals(Collections.singletonList(b),chart.rows(last));
        assertEquals(1,chart.choose("",0));
        assertEquals(last.rows,chart.rows(last));
        chart.accept(2,page(false,b,d));
        assertTrue(chart.tags.isEmpty());
    }
    @Test public void chartPositionSurvivesReorderingAndShorterPages()throws Exception{
        OnlineLists.Bookmark cursor=new OnlineLists.Bookmark();
        Library.Show selected=show("11","悬疑");
        cursor.remember(3,4,selected);
        assertEquals(3,cursor.page);
        assertEquals(1,cursor.resolve(Arrays.asList(show("3","古装"),show("11","悬疑"))));
        assertEquals(0,cursor.resolve(Collections.singletonList(show("9","悬疑"))));
    }
    @Test public void pageKeysReturnToFirstOrPreviouslyFocusedRankWhileArrowsUseTheEdge()throws Exception{
        OnlineLists.PageFocus pages=new OnlineLists.PageFocus();
        List<Library.Show> first=new ArrayList<>();
        for(int i=1;i<=20;i++)first.add(show(String.valueOf(i),"都市"));
        pages.remember(1,0,first.get(0));
        assertNull(pages.destination(2,false));
        pages.remember(2,0,show("21","都市"));
        assertEquals(0,pages.destination(1,false).resolve(first));
        assertEquals(2,pages.latest().page);
        pages.remember(1,11,first.get(11));
        assertEquals(11,pages.destination(1,false).resolve(first));
        assertEquals(0,pages.destination(1,false).resolve(Arrays.asList(first.get(11),first.get(0))));
        assertNull(pages.destination(1,true));
        assertNull(pages.destination(2,true));
    }
    @Test public void chartFocusIsScopedByPlatformChartAndExactFilters()throws Exception{
        OnlineLists.RankPositions positions=new OnlineLists.RankPositions();
        Map<String,String> filters=new LinkedHashMap<>();
        filters.put("period","week");filters.put("genre","urban");
        OnlineLists.PageFocus pages=positions.chart("red","popular",filters);
        pages.remember(2,4,show("25","都市"));
        assertNull(positions.chart("blue","popular",filters).latest());
        assertNull(positions.chart("red","new",filters).latest());
        assertNull(positions.chart("red","popular",Collections.emptyMap()).latest());
        filters.put("genre","costume");
        assertNull(positions.chart("red","popular",filters).latest());
        filters.clear();filters.put("genre","urban");filters.put("period","week");
        assertEquals(4,positions.chart("red","popular",filters).destination(2,false).index);
    }
    @Test public void searchScopesAndShortResultScreensRememberTheUnclampedOrigin(){
        Remote.PageMemory scopes=new Remote.PageMemory(),results=new Remote.PageMemory();
        int last=scopes.move(5,1,10,8);
        assertEquals(9,last);
        assertEquals(5,scopes.move(last,-1,10,8));
        int tail=results.move(11,1,15,6);
        assertEquals(14,tail);
        assertEquals(11,results.move(tail,-1,15,6));
        assertEquals(8,new Remote.PageMemory().move(tail,-1,15,6));
    }
    @Test public void commonValuesIncludeHiddenSelectionAndShortRowsExposeEveryOption(){
        assertEquals(Arrays.asList(0,1,2,3,8,-1),OnlineLists.visible(11,8,6));
        assertEquals(Arrays.asList(0,1,2),OnlineLists.visible(3,1,6));
        assertEquals(Arrays.asList(0,1,2,3,4),OnlineLists.visible(5,0,6));
    }
    @Test public void channelAndGroupedCataloguesUseOnlyDeclaredActions()throws Exception{
        JSONObject role=new JSONObject().put("permissions",new JSONObject().put("platforms",new JSONArray()
            .put(new JSONObject().put("id","red").put("name","红果"))));
        JSONObject menu=new JSONObject().put("classes",new JSONArray()
            .put(new JSONObject().put("id","short").put("group","channel").put("name","短剧"))
            .put(new JSONObject().put("id","period").put("group","genre").put("name","古装"))
            .put(new JSONObject().put("id","time").put("group","setting").put("name","穿越")));
        OnlineCatalog catalog=new OnlineCatalog(new Directory(role,false),"red",menu);
        List<OnlineCatalog.CategoryTab> tabs=catalog.tabs();
        assertEquals("题材",tabs.get(0).name);
        assertEquals("设定",tabs.get(1).name);
        assertEquals("短剧",tabs.get(2).name);
        assertTrue(tabs.get(1).contains(catalog.byId.get("time")));
        assertEquals("全部题材",catalog.shortcutTitle());
        Map<String,String> options=new LinkedHashMap<>();
        options.put("","全部");options.put("0","最新");options.put("1","最热");
        OnlineCatalog.Field field=new OnlineCatalog.Field("sort_type","全部推荐",options);
        assertEquals("默认",field.labels().get(0));
        Map<String,String> draft=new LinkedHashMap<>();
        field.assign(draft,1);assertEquals("0",draft.get("sort_type"));
        field.assign(draft,0);assertTrue(draft.isEmpty());
    }
}
