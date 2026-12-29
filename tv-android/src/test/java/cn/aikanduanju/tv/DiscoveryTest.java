package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;
import static cn.aikanduanju.tv.Library.*;
import static org.junit.Assert.*;

public class DiscoveryTest {
    private Show serialCard(String id,String title,int season,String series)throws Exception{
        JSONObject data=card(id).put("title",title).put("seriesKey",series)
            .put("tags",new JSONArray().put("武侠"));
        if(season>0)data.put("season",season);else data.remove("season");
        return policy(true).shows("s",new JSONArray().put(data)).get(0);
    }
    @Test public void visibleSeasonsShareOneSlotAcrossFeaturedRowsAndLeaveTheRawChartAlone()throws Exception{
        List<Show> page=new ArrayList<>(),rank=new ArrayList<>();
        Show watched=serialCard("watch","如故",1,"watch");watched.latest().apply(mark("watch",12));
        page.add(serialCard("a12","持械入宋：第十二季",0,""));
        page.add(serialCard("a11","持械入宋：第十一季",0,""));
        page.add(serialCard("b4","旧事前篇",4,"b"));
        for(int i=0;i<5;i++)page.add(serialCard("pick"+i,"同名剧",1,""));
        page.add(serialCard("b1","旧事后篇",1,"b"));
        page.add(serialCard("c3","云海第3季",0,""));
        page.add(serialCard("fresh","归人",1,""));
        rank.add(serialCard("a1","持械入宋：第一季",0,""));
        rank.add(serialCard("c1","云海第1季",0,""));
        rank.add(serialCard("c2","云海第2季",0,""));
        rank.add(serialCard("d","远山",1,""));
        List<Show> original=new ArrayList<>(rank);
        ChannelCatalog feed=ChannelCatalog.build(Collections.emptyList(),Collections.singletonList(watched),
            page,null,new TvUpdates(),rank,Collections.emptyList());
        assertEquals(7,feed.rows.get(ChannelCatalog.RECOMMEND).size());
        assertEquals(Arrays.asList(rank.get(1),rank.get(3)),feed.rows.get(ChannelCatalog.HOT));
        assertEquals(Collections.singletonList(page.get(10)),feed.rows.get(ChannelCatalog.LIKES));
        assertEquals(original,rank);assertEquals("持械入宋：第十二季",page.get(0).title);
        assertTrue(page.get(0).choices.isEmpty());assertFalse(page.get(0).latest().seasonKnown);
    }
    @Test public void onlineStripOmitsSiblingsOfTheFeatureTheChartAndOtherTiles()throws Exception{
        Show hero=serialCard("o1","深山",1,"one"),second=serialCard("o2","雪峰",2,"one");
        Show numberOne=serialCard("first","竹林第四季",0,""),sibling=serialCard("next","竹林第三季",0,"");
        Show first=serialCard("a","人生 · 第 1 季",0,""),later=serialCard("b","人生 · 第 2 季",0,"");
        Show same=serialCard("c","同名",1,""),other=serialCard("d","同名",1,"");
        Directory.Page chart=new Directory.Page(Collections.singletonList(numberOne),false,null,
            Collections.singletonMap(numberOne.key,1));
        OnlineLists.Lineup lineup=new OnlineLists.Lineup(Arrays.asList(hero,second,sibling,first,later,same,other),chart);
        assertEquals(Arrays.asList(hero,first,same,other),lineup.cards);
        assertEquals(1,lineup.rank(numberOne));
        assertEquals("next",sibling.latest().id);
    }
    @Test public void spacingOnlyAffectsPostersAndPreservesConflictingSeriesAndOrdinaryHomonyms()throws Exception{
        RecommendationSlots used=new RecommendationSlots();
        used.reserve(serialCard("first","江南旧事",0,"a"));
        assertTrue(used.contains(serialCard("next","江南旧事：第十一季",0,"")));
        assertFalse(used.contains(serialCard("other","江南旧事：第十一季",0,"b")));
        assertFalse(used.contains(serialCard("same","江南旧事",0,"")));
        assertFalse(used.contains(serialCard("longer","江南旧事后传第十一季",0,"")));
        assertFalse(used.contains(serialCard("word","江南旧事第一季的故事",0,"")));
        Show remote=policy(true).shows("t",new JSONArray().put(card("same").put("source","t")
            .put("title","江南旧事第2季"))).get(0);
        assertFalse(used.contains(remote));
    }
    private Directory policy(boolean enabled)throws Exception{
        return new Directory(new JSONObject("{user:{id:-2,username:'测试'},permissions:{local:true,favorites:true,updates:"
            +enabled+",platforms:[{id:'s',name:'短剧'},{id:'t',name:'长剧'}]}}"),false);
    }
    private JSONObject card(String id)throws Exception{
        return new JSONObject().put("source","s").put("id",id).put("title","同一片名").put("season",1)
            .put("totalEpisodes",25).put("playable",true);
    }
    private Show item(String id,String... tags)throws Exception{
        return policy(true).shows("s",new JSONArray().put(card(id).put("tags",new JSONArray(Arrays.asList(tags))))).get(0);
    }
    private JSONObject mark(String id,int pos)throws Exception{
        return card(id).put("episodeId","ep7").put("pos",pos).put("dur",120).put("at",500);
    }
    private List<Show> seasons(Directory policy,int first)throws Exception{
        JSONArray list=new JSONArray(),catalog=new JSONArray();
        for(int i=first;i<=16;i++)catalog.put(card("s"+i).put("season",i));
        for(int i:new int[]{16,12,11,7})list.put(card("s"+i).put("season",i).put("seriesKey","origin").put("seasons",catalog));
        list.put(card("x")).put(card("y"));
        return policy.shows("s",list);
    }
    @Test public void recommendationsChooseFirstOngoingOrEarliestVisibleAndNeverCollapseTheRawSeasonList()throws Exception{
        Directory policy=policy(true);
        List<Show> no=Collections.emptyList();
        WatchShelf person=new WatchShelf(policy,no,new JSONArray());
        List<Show> raw=seasons(policy,1),group=SeriesPolicy.select(raw,person);
        assertEquals(3,group.size());
        assertEquals("s1",group.get(0).latest().id);
        assertEquals("从第 1 季看",SeriesPolicy.action(group.get(0)));
        assertEquals("s12",raw.get(1).latest().id);assertEquals(6,raw.size());
        assertEquals("x",group.get(1).latest().id);assertEquals("y",group.get(2).latest().id);
        WatchShelf active=new WatchShelf(policy,no,new JSONArray().put(mark("s6",62).put("season",6)));
        Show watched=SeriesPolicy.select(seasons(policy,1),active).get(0);
        assertEquals("s6",watched.latest().id);assertEquals(62000,watched.latest().resumeMs);
        Show late=SeriesPolicy.select(seasons(policy,3),person).get(0);
        assertEquals("s3",late.latest().id);assertTrue(late.chooseSeason);
        assertTrue(SeriesPolicy.action(late).contains("最早第 3 季"));
        assertTrue(SeriesPolicy.select(seasons(policy,1),
            new WatchShelf(policy,no,new JSONArray().put(mark("s7",119).put("season",7)))).get(0).chooseSeason);
    }
    @Test public void aFinishedEpisodeWithAVerifiedSuccessorIsNotASeasonEnding()throws Exception{
        Directory account=policy(true);
        WatchShelf person=new WatchShelf(account,Collections.emptyList(),new JSONArray().put(mark("s6",119).put("season",6)));
        Show show=SeriesPolicy.select(seasons(account,1),person).get(0);
        assertEquals(0,SeriesPolicy.verifiedNext(show,null));
        for(int n:new int[]{8,9}){
            JSONArray episodes=new JSONArray().put(new JSONObject("{id:'ep7',number:7,available:true}"))
                .put(new JSONObject().put("id","ep"+n).put("number",n).put("available",true));
            Detail d=new Detail(new JSONObject().put("episodes",episodes),true);
            d.apply(show.latest(),false);
            assertEquals(n==8?8:0,SeriesPolicy.verifiedNext(show,d));
        }
    }
    @Test public void onlyTrustedEntriesCanBeSeriesChoicesAndAConflictingTableNeverDefinesTheStart()throws Exception{
        Directory policy=policy(true);
        List<Show> empty=Collections.emptyList();
        JSONArray related=new JSONArray().put(card("m").put("adult",true)).put(card("n").put("source","t"))
            .put(card("notYet").put("playable",false)).put(card("ok").put("season",3));
        JSONObject first=card("seed").put("season",7).put("seriesKey","g").put("seasons",related);
        WatchShelf member=new WatchShelf(policy,empty,new JSONArray());
        List<Show> choices=SeriesPolicy.select(policy.shows("s",new JSONArray().put(first)),member);
        assertEquals("ok",choices.get(0).latest().id);
        related.put(card("conflict").put("season",3));
        assertEquals("",SeriesPolicy.action(SeriesPolicy.select(policy.shows("s",new JSONArray().put(first)),member).get(0)));
    }
    private JSONObject change(String id,String event,String kind)throws Exception{
        return card(id).put("kind",kind).put("eventId",event).put("date","2026-12-28").put("at",900)
            .put("episodeId","ep121").put("personal",true).put("number",121).put("count",5);
    }
    @Test public void datedGroupsKeepAllEvidenceButPersonalKeepsWatchingFirstAndOnlyOneTarget()throws Exception{
        TvUpdates events=new TvUpdates();
        JSONObject added=change("new","a","added");
        events.add(policy(true),new JSONArray().put(added).put(added).put(change("new","b","gap"))
            .put(change("now","c","season").put("season",3).put("watching",true))
            .put(change("x","hidden","gap").put("adult",true)).put(change("z","future","forecast")));
        assertEquals(3,events.dates.size());assertEquals(2,events.personal.size());
        assertEquals("新增 5 集",events.dates.get(0).eventLabel);
        assertEquals("第 121 集可看",events.dates.get(1).eventLabel);
        assertEquals("第 3 季上线",events.personal.get(0).eventLabel);
        assertEquals("ep121",events.dates.get(1).eventEpisode);
        assertEquals("首次入库",TvUpdates.label(change("new","d","library")));
        assertEquals("全 80 集",TvUpdates.label(change("new","e","complete").put("count",80)));
    }
    @Test public void admissionTotalsUseTheWholeDateWithoutCountingOtherUpdates()throws Exception{
        TvUpdates changes=new TvUpdates();
        assertEquals(0,TvUpdates.admissions(changes.dates));
        JSONArray day=new JSONArray();
        for(int i=0;i<17;i++)day.put(change("s"+i,"event"+i,"library"));
        changes.add(policy(true),day);
        assertEquals(17,TvUpdates.admissions(changes.dates));
        changes.add(policy(true),new JSONArray().put(change("x","later","added").put("at",800)));
        assertEquals(17,TvUpdates.admissions(changes.dates));
        assertEquals(0,TvUpdates.admissions(Collections.singletonList(item("legacy"))));
        assertEquals("新增 5 集",changes.dates.get(17).eventLabel);
    }
    @Test public void oldServerSkipsCallsAndNewUsesOnlyPagedReadForOwnMember()throws Exception{
        try(MockWebServer web=new MockWebServer()){
            Station read=new Station(web.url("/").toString(),"","fixture",true).browse(1200);
            assertTrue(TvUpdates.read(policy(false),read).personal.isEmpty());
            assertEquals(0,web.getRequestCount());
            for(int i=0;i<2;i++)web.enqueue(new MockResponse().setBody(new JSONObject()
                .put("items",new JSONArray().put(change("s"+i,"e"+i,"gap").put("personal",i==0)))
                .put("hasMore",i==0).put("nextCursor",i==0?"stable":"").toString()));
            TvUpdates updates=TvUpdates.read(policy(true),read);
            assertEquals(2,updates.dates.size());assertEquals(1,updates.personal.size());
            assertEquals("/api/tv/updates?limit=100",web.takeRequest().getPath());
            assertEquals("/api/tv/updates?limit=100&cursor=stable",web.takeRequest().getPath());
            assertThrows(java.io.IOException.class,()->read.json("/api/downloads"));
            assertThrows(java.io.IOException.class,()->read.call("POST","/api/tv/updates",new JSONObject()));
            assertEquals(2,web.getRequestCount());
        }
    }
    @Test public void entryArtUsesOnlyTheCurrentMembersExactNonRatedLocalSeason()throws Exception{
        String poster="/api/offline/poster/dl-test-abc123?v=99";
        JSONObject local=new JSONObject("{source:'s',seriesId:'new',season:1,ready:1}").put("cover",poster);
        JSONObject row=change("new","event","library").put("cover","/api/tv/asset/sample.jpg");
        Directory noShelf=new Directory(new JSONObject("{permissions:{platforms:[{id:'s',name:'平台'}]}}"),false);
        for(int mode=0;mode<6;mode++){
            TvUpdates changes=new TvUpdates();
            changes.add(policy(true),new JSONArray().put(row));
            JSONObject data=new JSONObject(local.toString());
            if(mode==1)data.put("adult",true);
            if(mode==2)data.put("season",2);
            if(mode==3)data.put("source","t");
            if(mode==4)data.put("seriesId","other");
            Season stored=new Season(data),event=changes.dates.get(0).latest();
            String old=event.poster;
            changes.attachArtwork(mode==5?noShelf:policy(true),Collections.singletonMap(stored.key(),stored));
            assertEquals(mode==0?poster:old,event.poster);
            assertEquals(mode==0?old:"",changes.dates.get(0).eventCover);
            assertTrue(event.online);assertSame(event,changes.personal.get(0).latest());
            assertEquals("ep121",changes.dates.get(0).eventEpisode);
        }
    }
    @Test public void homepageEightRowsHaveEvidenceUniqueKeysStableTagsAndEmptyRowsVanish()throws Exception{
        List<Show> empty=Collections.emptyList(),recs=new ArrayList<>();
        Show viewing=item("1","武侠","都市");
        viewing.latest().apply(mark("1",30));
        Show arrived=Show.online(new Season(new JSONObject("{source:'s',seriesId:'3',season:1,addedAt:123,ready:1}")));
        Show saved=item("7","都市");
        TvUpdates changes=new TvUpdates();
        changes.add(policy(true),new JSONArray().put(change("1","keep","added")).put(change("2","news","added")));
        for(int i=0;i<7;i++)recs.add(item("r"+i,"武侠"));
        recs.add(item("weak","武侠"));recs.add(item("best","武侠","都市"));recs.add(item("tie","都市"));
        recs.add(item("different","探案"));
        ChannelCatalog feed=ChannelCatalog.build(Arrays.asList(arrived),Arrays.asList(viewing),recs,null,changes,
            Arrays.asList(item("1"),item("5")),Arrays.asList(saved));
        assertEquals(Arrays.asList("接着看","你追的剧更新了","推荐","最近入库","正在热播","你可能喜欢","我的收藏","换个口味"),
            new ArrayList<>(feed.rows.keySet()));
        assertEquals("best",feed.rows.get("你可能喜欢").get(0).latest().id);
        assertEquals("weak",feed.rows.get("你可能喜欢").get(1).latest().id);
        Set<String> unique=new HashSet<>();
        for(List<Show> rows:feed.rows.values())for(Show s:rows)assertTrue(unique.add(s.latest().key()));
        assertEquals(2,ChannelCatalog.build(Arrays.asList(arrived),empty,recs.subList(0,2)).rows.size());
        assertEquals(1,ChannelCatalog.build(empty,Arrays.asList(viewing),empty).rows.size());
        assertTrue(ChannelCatalog.build(empty,empty,empty).rows.isEmpty());
        assertFalse(ChannelCatalog.build(empty,empty,recs).rows.containsKey("你可能喜欢"));
    }
    @Test public void interestsUseRemainingVisibleLibraryAndChartWithoutReusingSeasons()throws Exception{
        Show viewed=item("watched","武侠","成长");
        viewed.latest().apply(mark("watched",40));
        List<Show> page=new ArrayList<>(),library=new ArrayList<>(),chart=new ArrayList<>();
        for(int i=0;i<7;i++){
            page.add(item("rec"+i,"武侠"));library.add(item("shelf"+i,"武侠"));chart.add(item("rank"+i,"武侠"));
        }
        page.add(item("a","武侠"));
        Show sibling=item("b","武侠");
        sibling.latest().seriesKey="one";page.get(7).latest().seriesKey="one";
        page.add(sibling);
        Show localPair=new Show("s\ngroup:known","系列作品");
        localPair.seasons.add(item("duo1","武侠","成长").latest());
        localPair.seasons.add(item("duo2","武侠").latest());
        library.add(localPair);page.add(item("duo2","武侠"));
        Show already=new Show("s\ngroup:previous","已看系列");
        already.seasons.add(viewed.latest());already.seasons.add(item("watched2","武侠").latest());
        library.add(already);page.add(item("watched2","成长"));
        library.add(item("star","武侠"));library.add(item("unrelated","都市"));
        for(int i=7;i<11;i++)library.add(item("shelf"+i,"成长"));
        chart.add(item("tail","武侠","成长"));
        List<Show> stars=Collections.singletonList(item("star","成长"));
        ChannelCatalog feed=ChannelCatalog.build(library,Collections.singletonList(viewed),page,null,new TvUpdates(),chart,stars);
        List<String> ids=new ArrayList<>();
        for(Show show:feed.rows.get(ChannelCatalog.LIKES))ids.add(show.latest().id);
        assertEquals(7,ids.size());
        assertTrue(ids.containsAll(Arrays.asList("a","duo1","tail","shelf7","shelf8","shelf9","shelf10")));
        assertEquals("star",feed.rows.get(ChannelCatalog.FAVORITES).get(0).latest().id);
        assertEquals(8,chart.size());assertEquals("rank0",chart.get(0).latest().id);
        assertFalse(ChannelCatalog.build(library,Collections.emptyList(),page,null,new TvUpdates(),chart,
            Collections.emptyList()).rows.containsKey(ChannelCatalog.LIKES));
    }
    @Test public void bareFavoriteCanOnlyBorrowTopicsFromTheSameVisibleSeason()throws Exception{
        List<Show> empty=Collections.emptyList(),recs=new ArrayList<>();
        for(int i=0;i<7;i++)recs.add(item("r"+i,"都市"));
        recs.add(item("match","探案"));
        List<Show> saved=Collections.singletonList(item("star"));
        Show local=item("star","探案");
        ChannelCatalog feed=ChannelCatalog.build(Collections.singletonList(local),empty,recs,null,new TvUpdates(),empty,saved);
        assertEquals("match",feed.rows.get(ChannelCatalog.LIKES).get(0).latest().id);
        assertTrue(saved.get(0).latest().tags.isEmpty());
        for(String row:Arrays.asList("{source:'t',seriesId:'star',season:1}","{source:'s',seriesId:'star',season:2}",
                "{source:'s',seriesId:'star',season:1,adult:true}","{source:'s',seriesId:'x',season:1}")){
            Show other=Show.online(new Season(new JSONObject(row).put("tags",new JSONArray().put("探案"))));
            assertFalse(ChannelCatalog.build(Collections.singletonList(other),empty,recs,null,new TvUpdates(),empty,saved)
                .rows.containsKey(ChannelCatalog.LIKES));
        }
    }
    @Test public void favoritesSliceOnlyVerifiedCompletionAndUpdatesRemainAnOverlay()throws Exception{
        List<Show> items=new ArrayList<>();
        for(String state:new String[]{"watching","completed","unwatched","unknown"})
            items.add(policy(true).shows("s",new JSONArray().put(card(state).put("watchState",state)
                .put("hasUpdate","watching".equals(state)))).get(0));
        assertEquals(4,FavoriteCatalog.filter(items,0,true).size());
        for(int scope=1;scope<=4;scope++)assertEquals(1,FavoriteCatalog.filter(items,scope,true).size());
        assertEquals(FavoriteCatalog.filter(items,4,true),FavoriteCatalog.filter(items,1,true));
        assertTrue(FavoriteCatalog.filter(items,4,false).isEmpty());
        Season last=item("8").latest();last.apply(mark("8",119));
        assertEquals(-1,FavoriteCatalog.scope(last));
    }
    @Test public void hiddenMarkNeedsExactMemberSeasonAndNewerValidProgressBeforeShowingAgain()throws Exception{
        String member=HiddenHistory.member("http://site",-3,"opaque");
        assertNotEquals(member,HiddenHistory.member("http://other",-3,"opaque"));
        assertNotEquals(member,HiddenHistory.member("http://site",-4,"other"));
        JSONObject stored=new JSONObject();
        HiddenHistory.Store persist=(key,at)->{try{stored.put(key,at);return true;}catch(JSONException e){return false;}};
        Show selected=item("1");Season s=selected.latest();s.apply(mark("1",30));
        HiddenHistory book=new HiddenHistory(member,stored,persist);
        assertFalse(new HiddenHistory("",null,null).enabled(s));
        assertFalse(new HiddenHistory(member,null,(k,v)->false).set(s,true));
        assertTrue(book.set(s,true));assertTrue(book.hidden(s));assertTrue(book.set(s,false));assertFalse(book.hidden(s));
        book.set(s,true);
        HiddenHistory reload=new HiddenHistory(member,stored,persist);
        assertTrue(reload.filter(Collections.singletonList(selected)).isEmpty());
        assertEquals(30000,s.resumeMs);
        assertFalse(reload.hidden(item("2").latest()));
        s.apply(mark("1",19).put("at",400));assertTrue(reload.hidden(s));
        s.apply(mark("1",0).put("at",501));assertTrue(reload.hidden(s));
        List<Show> empty=Collections.emptyList(),recs=new ArrayList<>();
        for(int i=1;i<=8;i++)recs.add(item(Integer.toString(i)));
        List<Show> visible=ChannelCatalog.build(empty,empty,recs,null,new TvUpdates(),empty,empty,reload).rows.get("推荐");
        assertEquals(7,visible.size());assertEquals("8",visible.get(6).latest().id);
        s.apply(mark("1",45).put("at",502));assertFalse(reload.hidden(s));
    }
    @Test public void siteMidnightDoesNotFollowTheTelevisionTimeZone(){
        assertEquals("1970-01-01",TvUpdates.siteDay().format(new Date(16*3600000-1)));
        assertEquals("1970-01-02",TvUpdates.siteDay().format(new Date(16*3600000)));
    }
}
