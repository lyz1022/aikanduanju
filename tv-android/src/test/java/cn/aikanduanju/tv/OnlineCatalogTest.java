package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;
import okhttp3.HttpUrl;
import okhttp3.mockwebserver.*;

public class OnlineCatalogTest {
    private Directory account(boolean adult)throws Exception{
        JSONObject p=new JSONObject().put("adult",true).put("local",true)
            .put("platforms",new JSONArray().put(new JSONObject().put("id","red").put("name","红果")));
        return new Directory(new JSONObject().put("permissions",p),adult);
    }
    private Station station(MockWebServer service){
        return new Station(service.url("/").toString(),"","test-tv",true);
    }
    private JSONObject section(String id,String name,String group)throws Exception{
        return new JSONObject().put("id",id).put("name",name).put("group",group);
    }
    private JSONObject field(String key,String name,String value,String label)throws Exception{
        return new JSONObject().put("key",key).put("name",name)
            .put("value",new JSONArray().put(new JSONObject().put("n","全部").put("v",""))
                .put(new JSONObject().put("n",label).put("v",value)));
    }
    private JSONObject card(String id,int rank)throws Exception{
        return new JSONObject().put("id",id).put("title","剧目 "+id).put("source","red").put("rank",rank)
            .put("tags",new JSONArray().put("作品标签")).put("wide","/api/tv/asset/photo.jpg");
    }
    private JSONObject home()throws Exception{
        JSONArray menu=new JSONArray().put(section("short","短剧","channel"))
            .put(section("rank_hot","红果热播榜","rank"))
            .put(section("rank_ai","AI 榜","rank"))
            .put(section("11@古言+重生","古言","setting"))
            .put(section("private","隐藏","genre").put("hidden",true))
            .put(section("mature","分级","genre").put("isAdult",1))
            .put(section("foreign","其他来源","genre").put("source","elsewhere"));
        JSONArray conditions=new JSONArray().put(field("background","背景","cate_1","都市"))
            .put(field("setting","设定","cate_36","重生"));
        return new JSONObject().put("classes",menu).put("filters",new JSONObject().put("short",conditions))
            .put("supportsRecommend",true).put("homeTid","short").put("items",new JSONArray().put(card("one",93)));
    }
    private void reply(MockWebServer service,JSONObject response){
        service.enqueue(new MockResponse().setBody(response.toString()));
    }
    @Test public void rankCaptionOmitsTheVisibleTabButPreservesSelectedFilters()throws Exception{
        JSONObject input=home();
        input.getJSONObject("filters").put("rank_hot",new JSONArray().put(field("time","时间","week","本周")));
        OnlineCatalog.Section section=new OnlineCatalog(account(false),"red",input).ranks.get(0);
        assertEquals("",section.selection(Collections.emptyMap(),false));
        Map<String,String> filters=Collections.singletonMap("time","week");
        assertEquals("本周",section.selection(filters,false));
        assertEquals(section.name+" · 本周",section.selection(filters,true));
    }
    @Test public void onlineSeasonsDistinguishIdenticalTitlesWithoutInferringFromTheirTextOrOrder()throws Exception{
        JSONArray cards=new JSONArray();
        for(int value:new int[]{1,2,0,-1}){
            JSONObject row=card(String.valueOf(value),5).put("title","同剧第三季").put("totalEpisodes",12);
            if(value>=0)row.put("season",value);
            cards.put(row);
        }
        List<Library.Show> rows=account(false).shows("red",cards);
        assertEquals(4,rows.size());
        assertEquals("第 1 季 · 12 集",OnlineLists.searchMeta(rows.get(0)));
        assertEquals("第 2 季 · 12 集",OnlineLists.searchMeta(rows.get(1)));
        assertEquals("12 集",OnlineLists.searchMeta(rows.get(2)));
        assertEquals("12 集",OnlineLists.searchMeta(rows.get(3)));
        assertEquals("",OnlineLists.season(rows.get(3).latest()));
    }
    @Test public void startUsesTheDeclaredChannelEvenWhenShortcutsOpenIndividualGenres()throws Exception{
        JSONObject input=home();
        input.put("classes",new JSONArray().put(section("other","精选","channel"))
            .put(section("short","短剧","channel")));
        input.getJSONObject("filters").put("short",new JSONArray()
            .put(field("topic","全部主题","cate_3","玄幻"))
            .put(field("sort_type","全部推荐","2","最新")));
        OnlineCatalog menu=new OnlineCatalog(account(false),"red",input);
        assertEquals("short",menu.firstCategory().id);
        assertSame(menu.firstCategory(),menu.shortcuts().get(0).section);
        OnlineCatalog.Field topic=menu.featuredField(),sort=menu.firstCategory().fields.get(1);
        assertEquals("主题",topic.label());
        assertEquals("全部",topic.selectedValue(Collections.emptyMap()));
        assertEquals("玄幻",topic.selectedValue(menu.shortcuts().get(0).extend));
        assertEquals("排序",sort.label());
        assertEquals("默认",sort.selectedValue(Collections.emptyMap()));
        assertEquals("最新",sort.selectedValue(Collections.singletonMap("sort_type","2")));
        input.getJSONArray("classes").put(section("urban","都市","genre"));
        menu=new OnlineCatalog(account(false),"red",input);
        assertEquals("short",menu.firstCategory().id);
        assertEquals("urban",menu.shortcuts().get(0).section.id);
    }
    @Test public void huolongStartsAndResetsAtVerifiedInsteadOfNewOrTheFirstGenre()throws Exception{
        JSONObject input=new JSONObject().put("homeTid","verified").put("recommendTid","new")
            .put("supportsRecommend",true).put("classes",new JSONArray()
                .put(section("verified","全部","channel")).put(section("hot","最热","channel"))
                .put(section("new","最新","channel")).put(section("itype-1","玄幻","genre"))
                .put(section("itype-2","都市","genre")).put(section("setting-1","系统","setting")));
        JSONObject role=new JSONObject().put("permissions",new JSONObject().put("platforms",new JSONArray()
            .put(new JSONObject().put("id","huolong").put("name","腾讯火龙漫剧"))));
        Directory directory=new Directory(role,false);
        OnlineCatalog menu=new OnlineCatalog(directory,"huolong",input);
        assertEquals("verified",menu.firstCategory().id);
        assertTrue(menu.ranks.isEmpty());
        assertEquals(3,menu.tabs().size());
        OnlineCatalog.CategoryTab genres=menu.tabs().get(0),channels=menu.tabs().get(2);
        assertEquals(Arrays.asList("全部","玄幻","都市"),genres.labels(menu));
        assertEquals("频道",channels.name);
        assertEquals(Arrays.asList("全部","最热","最新"),channels.labels(menu));
        assertSame(menu.all,genres.choice(menu,0));
        assertSame(menu.all,channels.choice(menu,0));
        assertEquals("itype-2",genres.choice(menu,2).id);
        assertEquals(2,genres.index(menu,menu.byId.get("itype-2")));
        assertEquals("免费漫剧",menu.scope(menu.all,Collections.emptyMap()));
        assertTrue(menu.scope(genres.choice(menu,1),Collections.emptyMap()).contains("玄幻"));
        try(MockWebServer service=new MockWebServer()){
            service.start();
            for(int page=1;page<=2;page++){
                reply(service,new JSONObject().put("items",new JSONArray()).put("tid","verified"));
                directory.category(station(service),menu,genres.choice(menu,0),Collections.emptyMap(),page);
                HttpUrl url=service.takeRequest().getRequestUrl();
                assertEquals("/api/tv/category",url.encodedPath());
                assertEquals("verified",url.queryParameter("tid"));
                assertEquals(String.valueOf(page),url.queryParameter("page"));
                assertNull(url.queryParameter("extend"));
            }
        }
    }
    @Test public void declaredAllGenreIsOneActionAndKeepsItsOriginalId()throws Exception{
        JSONObject input=new JSONObject().put("homeTid","column:5").put("classes",new JSONArray()
            .put(section("column:5","精选","topic")).put(section("0","全部","genre"))
            .put(section("8","古装","genre")).put(section("3","冒险","genre")));
        OnlineCatalog menu=new OnlineCatalog(account(false),"red",input);
        OnlineCatalog.CategoryTab genres=menu.tabs().get(0);
        assertEquals("0",menu.firstCategory().id);
        assertEquals("全部剧目",menu.scope(menu.all,Collections.emptyMap()));
        assertEquals(Arrays.asList("全部","古装","冒险"),genres.labels(menu));
        assertEquals("0",genres.choice(menu,0).id);
        assertEquals("3",genres.choice(menu,2).id);
        assertEquals(2,menu.shortcuts().size());
        assertEquals("古装",menu.shortcuts().get(0).title);
        assertSame(menu.all,menu.tabs().get(1).choice(menu,0));
    }
    @Test public void sourceWithoutAllKeepsItsHomeScopeAndNeverInventsAClass()throws Exception{
        JSONObject input=new JSONObject().put("homeTid","top").put("classes",new JSONArray()
            .put(section("top","热门榜","rank")).put(section("hidden","全部","genre").put("hidden",true))
            .put(section("68@都市","都市","genre")).put(section("0","仙侠","genre")));
        OnlineCatalog menu=new OnlineCatalog(account(false),"red",input);
        assertNull(menu.firstCategory());
        assertEquals("首页片单",menu.scope(null,Collections.emptyMap()));
        OnlineCatalog.CategoryTab genres=menu.tabs().get(0);
        assertEquals(Arrays.asList("首页片单","都市","仙侠"),genres.labels(menu));
        assertNull(genres.choice(menu,0));
        assertEquals("68@都市",genres.choice(menu,1).id);
        assertEquals("0",genres.choice(menu,2).id);
        input.put("homeTid","1");
        input.getJSONArray("classes").put(section("1","热播剧","channel")).put(section("2","新剧","channel"));
        menu=new OnlineCatalog(account(false),"red",input);
        OnlineCatalog.CategoryTab channels=menu.tabs().get(1);
        assertEquals("1",menu.firstCategory().id);
        assertEquals(Arrays.asList("热播剧","新剧"),channels.labels(menu));
        assertEquals("2",channels.choice(menu,1).id);
        assertEquals(1,channels.index(menu,menu.byId.get("2")));
        assertEquals("1",menu.tabs().get(0).choice(menu,0).id);
    }
    @Test public void legacyHomeHasNoSyntheticClassificationOrRanking()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Directory account=account(false);
            Station station=station(service);
            reply(service,new JSONObject().put("items",new JSONArray().put(card("one",9))).put("hasMore",true));
            Directory.Page page=account.page(station,"red","",1);
            assertTrue(page.hasMore);
            assertFalse(page.menu.reported);
            assertTrue(page.menu.ranks.isEmpty());
            assertTrue(page.menu.categories.isEmpty());
            assertTrue(page.menu.shortcuts().isEmpty());
            assertEquals("首页片单",page.menu.shortcutTitle());
            assertEquals(0,page.rank(page.rows.get(0)));
            assertEquals("作品标签",page.rows.get(0).latest().tags.get(0));
            assertEquals("/api/tv/asset/photo.jpg",page.rows.get(0).latest().wide);
            assertThrows(IOException.class,()->account.recommend(station,page.menu,1));
            assertEquals(1,service.getRequestCount());
            assertEquals("/api/tv/home",service.takeRequest().getRequestUrl().encodedPath());
        }
    }
    @Test public void combinationUsesOnlyFieldsPublishedForSelectedClassAcrossPages()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Directory account=account(false);
            Station station=station(service);
            reply(service,home());
            OnlineCatalog menu=account.page(station,"red","",1).menu;
            service.takeRequest();
            assertTrue(menu.reported);
            assertEquals(2,menu.ranks.size());
            assertEquals(2,menu.categories.size());
            assertEquals(Arrays.asList("channel","setting"),menu.groups);
            assertEquals(1,menu.shortcuts().size());
            assertEquals("都市",menu.shortcuts().get(0).title);
            OnlineCatalog.Section section=menu.byId.get("short");
            Map<String,String> selected=new LinkedHashMap<>();
            selected.put("background","cate_1");selected.put("setting","cate_36");
            assertEquals("短剧 · 都市 · 重生",section.selection(selected));
            for(int n=1;n<=2;n++){
                reply(service,new JSONObject().put("items",new JSONArray().put(card("c"+n,2)))
                    .put("tid","short").put("hasMore",n==1));
                Directory.Page response=account.category(station,menu,section,selected,n);
                assertSame(menu,response.menu);
                assertEquals(n==1,response.hasMore);
                assertEquals(0,response.rank(response.rows.get(0)));
                RecordedRequest request=service.takeRequest();
                assertEquals("test-tv",request.getHeader("X-Auth-Token"));
                HttpUrl url=request.getRequestUrl();
                assertEquals("/api/tv/category",url.encodedPath());
                assertEquals("red",url.queryParameter("source"));
                assertEquals("short",url.queryParameter("tid"));
                assertEquals(String.valueOf(n),url.queryParameter("page"));
                assertNull(url.queryParameter("adult"));
                JSONObject extend=new JSONObject(url.queryParameter("extend"));
                assertEquals(2,extend.length());
                for(String key:selected.keySet())assertEquals(selected.get(key),extend.getString(key));
            }
            assertThrows(IOException.class,()->account.category(station,menu,menu.ranks.get(0),selected,1));
            assertThrows(IOException.class,()->account.category(station,menu,section,Collections.singletonMap("setting","cate_1"),1));
            assertThrows(IOException.class,()->account.category(station,menu,section,selected,501));
            assertThrows(Station.Denied.class,()->account(true).category(station,menu,section,selected,1));
            assertEquals(3,service.getRequestCount());
        }
    }
    @Test public void recommendationAndTrueRanksCannotBeConfused()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Directory account=account(false);
            Station station=station(service);
            OnlineCatalog menu=new OnlineCatalog(account,"red",home());
            assertTrue(menu.supportsRecommend);
            assertTrue(menu.recommendTid.isEmpty());
            JSONArray items=new JSONArray().put(card("restricted",1).put("adult",true))
                .put(card("best",7)).put(card("best",8)).put(card("unknown",0)).put(card("last",35));
            reply(service,new JSONObject().put("items",items));
            Directory.Page rec=account.recommend(station,menu,2);
            assertEquals(3,rec.rows.size());
            assertEquals(0,rec.rank(rec.rows.get(0)));
            HttpUrl recUrl=service.takeRequest().getRequestUrl();
            assertEquals("/api/tv/recommend",recUrl.encodedPath());
            assertEquals("2",recUrl.queryParameter("page"));
            assertNull(recUrl.queryParameter("tid"));
            reply(service,new JSONObject().put("items",items).put("tid","rank_hot"));
            Directory.Page ranked=account.category(station,menu,menu.ranks.get(0),Collections.emptyMap(),2);
            HttpUrl url=service.takeRequest().getRequestUrl();
            assertEquals("rank_hot",url.queryParameter("tid"));
            assertNull(url.queryParameter("extend"));
            assertEquals(7,ranked.rank(ranked.rows.get(0)));
            assertEquals(0,ranked.rank(ranked.rows.get(1)));
            assertEquals(35,ranked.rank(ranked.rows.get(2)));
            reply(service,new JSONObject().put("items",items).put("tid","rank_ai"));
            assertThrows(IOException.class,()->account.category(station,menu,menu.ranks.get(0),Collections.emptyMap(),1));
        }
    }
    @Test public void classIdentityUsesServerIdAndExplicitAdultApproval()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Directory account=account(true);
            Station station=station(service);
            OnlineCatalog menu=new OnlineCatalog(account,"red",home());
            assertTrue(menu.byId.containsKey("mature"));
            assertFalse(menu.byId.containsKey("private"));
            assertFalse(menu.byId.containsKey("foreign"));
            OnlineCatalog.Section setting=menu.group("setting").get(0);
            reply(service,new JSONObject().put("items",new JSONArray()).put("tid",setting.id));
            assertTrue(account.category(station,menu,setting,Collections.emptyMap(),1).rows.isEmpty());
            HttpUrl url=service.takeRequest().getRequestUrl();
            assertEquals("1",url.queryParameter("adult"));
            assertEquals("11@古言+重生",url.queryParameter("tid"));
            assertNull(url.queryParameter("extend"));
            OnlineCatalog changed=new OnlineCatalog(account,"red",home());
            assertThrows(IOException.class,()->account.category(station,changed,setting,Collections.emptyMap(),1));
            assertEquals(1,service.getRequestCount());
        }
    }
    @Test public void previewRequestsOnlyTheExactHistoryEpisode()throws Exception{
        try(MockWebServer service=new MockWebServer()){
            service.start();
            Directory account=account(false);
            Station station=station(service);
            Library.Season season=account.shows("red",new JSONArray().put(card("one",1))).get(0).latest();
            reply(service,new JSONObject().put("source","red").put("id","one").put("episodeId","stable_45")
                .put("url","/api/tv/asset/verified.mp4"));
            account.play(station,season,"stable_45");
            RecordedRequest request=service.takeRequest();
            assertEquals("/api/tv/play",request.getPath());
            assertEquals("stable_45",new JSONObject(request.getBody().readUtf8()).getString("episodeId"));
            assertEquals("",season.resumeId);
            assertThrows(Station.Denied.class,()->account.play(station,season,""));
            assertEquals(1,service.getRequestCount());
        }
    }
}
