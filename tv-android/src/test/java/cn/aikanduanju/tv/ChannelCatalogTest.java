package cn.aikanduanju.tv;

import org.json.JSONObject;
import org.junit.Test;
import java.util.*;
import static org.junit.Assert.*;
import static cn.aikanduanju.tv.Library.*;

public class ChannelCatalogTest {
    @Test public void holdingOkConsumesTheReleaseAndCannotHideTwice(){
        ShelfSelection.Removal hold=new ShelfSelection.Removal();
        hold.start(23,2000);
        assertEquals(ShelfSelection.Removal.PLAY,hold.release(23,2120));
        hold.start(23,3000);
        assertFalse(hold.due(4199));
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(23,4199));
        hold.start(23,5000);
        assertEquals(0f,hold.fraction(5100),0.0001f);
        assertEquals(.5f,hold.fraction(5750),0.0001f);
        assertTrue(hold.due(6200));
        assertEquals(ShelfSelection.Removal.HIDE,hold.release(23,6200));
        assertFalse(hold.due(7200));
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(23,7400));
        hold.start(66,8000);hold.cancel();
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(66,10000));
        hold.start(23,11000);
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(66,11080));
        hold.start(23,12000);
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(23,12300));
        hold.start(23,15000);
        assertTrue(hold.fraction(15700)>0);
        assertEquals(ShelfSelection.Removal.CANCEL,hold.release(23,15000));
    }
    private Show item(String source,String id,int updated,boolean restricted)throws Exception{
        Show show=new Show(source+"\n"+id,"同名作品");
        show.seasons.add(new Season(new JSONObject().put("source",source).put("seriesId",id)
            .put("contentUpdatedAt",updated).put("adult",restricted).put("ready",1)));
        return show;
    }
    @Test public void featuredReservesGroupedIdsAndDoesNotLeakAnotherSeason()throws Exception{
        Show grouped=new Show("p\ngroup:g","剧集");
        Show other=item("other","sameId",0,false);
        Show s1=item("p","sameId",200,false),s2=item("p","second",300,false);
        s1.latest().lastPlayed=55;s1.latest().resumeMs=30000;s1.latest().ratio=.5;
        s1.latest().resumeId="e7";s1.latest().resumeDurationMs=60000;
        grouped.seasons.add(s1.latest());grouped.seasons.add(s2.latest());
        Show rejected=item("p","private",301,true);
        ChannelCatalog shelf=ChannelCatalog.build(Collections.singletonList(grouped),
            Arrays.asList(grouped,rejected),Arrays.asList(s1,s2,other,rejected));
        assertEquals(Arrays.asList("接着看","推荐"),new ArrayList<>(shelf.rows.keySet()));
        assertEquals(Collections.singletonList(grouped),shelf.rows.get("接着看"));
        assertEquals(Collections.singletonList(other),shelf.rows.get("推荐"));
        assertSame(s1.latest(),grouped.latest());
        assertSame(s2.latest(),grouped.updatedSeason());
        assertEquals("内容更新",grouped.updatedSeason().changeLabel);
    }
    @Test public void contentTimesCannotBePassedOffAsFirstAddedDates()throws Exception{
        List<Show> items=new ArrayList<>();
        for(int n=1;n<=10;n++)items.add(item("a","id"+n,n,false));
        Show finished=item("a","old",0,false);
        finished.latest().lastPlayed=400;finished.latest().resumeMs=9000;finished.latest().ratio=.98;
        items.add(finished);
        ChannelCatalog shelf=ChannelCatalog.build(items,Collections.singletonList(finished),Collections.emptyList());
        assertFalse(shelf.rows.containsKey("最近入库"));
        assertEquals(items.subList(0,7),shelf.rows.get("本地片库"));
        assertFalse(shelf.rows.containsKey("接着看"));
        assertFalse(shelf.rows.containsKey("在线观看"));
    }
    @Test public void firstRealWideArtSelectsTheFiveCardLayout()throws Exception{
        List<Show> items=new ArrayList<>();
        for(int n=0;n<8;n++)items.add(item("a","id"+n,n,false));
        String path="/api/offline/poster/landscape";
        Season wide=new Season(new JSONObject().put("source","a").put("seriesId","wide")
            .put("wide",path).put("downloadedAt",900).put("addedAt",900));
        assertTrue(ChannelCatalog.landscape(wide));
        assertEquals("最近变动",wide.changeLabel);
        Show hero=new Show("hero","横图");hero.seasons.add(wide);items.add(hero);
        ChannelCatalog shelf=ChannelCatalog.build(items,Collections.emptyList(),Collections.emptyList());
        assertEquals(Collections.singletonList(hero),shelf.rows.get("最近入库"));
        assertFalse(ChannelCatalog.landscape(new Season(new JSONObject().put("wide",path).put("cover",path))));
    }
    @Test public void updateNamesTheAffectedSeasonAndOnlyItsPlayableCount()throws Exception{
        Show show=item("a","old",1,false);
        assertEquals("现有 1 集",ChannelCatalog.updateLabel(show,show.updatedSeason()));
        Season latest=new Season(new JSONObject().put("season",3).put("ready",71).put("total",80)
            .put("downloadedAt",25).put("contentUpdatedAt",25));
        show.seasons.add(latest);
        assertEquals("第 3 季 · 现有 71 集",ChannelCatalog.updateLabel(show,show.updatedSeason()));
        assertEquals(81,show.count());
    }
    @Test public void missingCountsAndTiedTimestampsDoNotInventAnUpdate()throws Exception{
        Show show=new Show("s","长视频");
        show.seasons.add(new Season(new JSONObject().put("addedAt",1).put("downloadedAt",1)));
        assertEquals("",ChannelCatalog.updateLabel(show,show.updatedSeason()));
    }
    @Test public void continueCardDoesNotInventAnEpisodeForAMissingAnchor()throws Exception{
        Season s=item("a","record",1,false).latest();
        s.resumeMs=32500;
        assertEquals("00:32",ChannelCatalog.cardProgress(s));
        s.resumeId="merged";assertEquals("长视频 · 00:32",ChannelCatalog.cardProgress(s));
        s.resumeId="e482";s.resumeNumber=482;
        assertEquals("第482集 · 00:32",ChannelCatalog.cardProgress(s));
        assertFalse(s.seasonKnown);
        assertTrue(new Season(new JSONObject().put("season",1)).seasonKnown);
    }
    @Test public void badgeQuotesOnlyAnExplicitTerminalSeasonAndNeverChangesIdentity()throws Exception{
        JSONObject row=new JSONObject().put("source","hongguo").put("seriesId","101").put("title","持械入宋：第十二季");
        Season sample=new Season(row,true);
        assertEquals("第十二季",ChannelCatalog.badge(sample));
        assertFalse(sample.seasonKnown);
        assertEquals(1,sample.number);
        assertEquals("hongguo\n101",sample.key());
        assertEquals("第12季",ChannelCatalog.badge(new Season(row.put("title","作品第12季"),true)));
        for(String title:new String[]{"四季","12","小镇第2季归来","第三季","记录2025","第7集","短剧2"})
            assertEquals("",ChannelCatalog.badge(new Season(row.put("title",title),true)));
        row.put("title","特别篇第二季").put("season",5);
        assertEquals("第5季",ChannelCatalog.badge(new Season(row,true)));
    }
    private Show watching()throws Exception{
        JSONObject row=new JSONObject().put("source","p").put("seriesId","one").put("title","云上")
            .put("season",1).put("total",1).put("ready",1).put("resume",
                new JSONObject().put("id","e1").put("pos",3).put("dur",35).put("at",42));
        Show show=new Show("one","云上");show.seasons.add(new Season(row));
        return show;
    }
    @Test public void invalidOrFinishedHistoryNeverLeadsFeatured()throws Exception{
        for(int mode=0;mode<4;mode++){
            Show show=watching();
            Season s=show.latest();
            if(mode==0)s.resumeId="";
            if(mode==1)s.resumeDurationMs=0;
            if(mode==2)s.resumeMs=s.resumeDurationMs+100;
            if(mode==3){s.resumeMs=s.resumeDurationMs;s.ratio=1;}
            ChannelCatalog shelf=ChannelCatalog.build(Collections.emptyList(),Collections.singletonList(show),Collections.emptyList());
            assertFalse(shelf.rows.containsKey("接着看"));
        }
    }
    @Test public void shelfPositionShowsConfirmedInformationFirst()throws Exception{
        Show show=watching();
        Season s=show.latest();
        assertEquals("第 1 季 · 00:03",ShelfProgress.position(s));
        assertEquals("",ShelfProgress.total(show,s,0));
        assertEquals("共 151 集",ShelfProgress.total(show,s,151));
        assertEquals(3d/35,ShelfProgress.fraction(s),1e-6);
        s.resumeNumber=7;s.resumeMs=62000;s.resumeDurationMs=125000;
        assertEquals("第 1 季 · 第 7 集 · 01:02",ShelfProgress.position(s));
        s.resumeDurationMs=0;
        assertEquals(0,ShelfProgress.fraction(s),0);
    }
    @Test public void historyActionsFollowVisualOrderAndDoNotDuplicateThePrimary()throws Exception{
        Season s=watching().latest();
        ShelfProgress.Action state=ShelfProgress.action(s,null);
        assertEquals("继续观看",state.label);
        assertEquals(0,state.move(-1,1));
        assertEquals(-1,state.move(0,-1));
        assertEquals(1,state.move(0,1));
        assertEquals(1,state.move(1,1));
        assertEquals(0,state.move(1,-1));
        assertEquals(-1,state.move(-1,-1));
        Library.Detail empty=new Library.Detail(new JSONObject());
        assertEquals(-1,ShelfProgress.action(s,empty).move(-1,1));
        org.json.JSONArray items=new org.json.JSONArray()
            .put(new JSONObject().put("id","e1").put("number",1).put("available",true))
            .put(new JSONObject().put("id","e2").put("number",2).put("available",true));
        Library.Detail two=new Library.Detail(new JSONObject().put("episodes",items),true);
        s.resumeMs=s.resumeDurationMs;s.ratio=1;two.apply(s,false);
        assertEquals("播放第 2 集",ShelfProgress.action(s,two).label);
        items.getJSONObject(1).put("number",5);
        Library.Detail gap=new Library.Detail(new JSONObject().put("episodes",items),true);
        gap.apply(s,false);
        assertEquals("选择分集",ShelfProgress.action(s,gap).label);
        assertEquals(1,ShelfProgress.action(s,gap).move(-1,1));
        assertEquals(-1,ShelfProgress.action(s,gap).move(1,-1));
    }
    @Test public void shelfReturnKeepsSurvivingRowsAndDoesNotReviveRemovedItems()throws Exception{
        Show a=item("p","a",1,false),b=item("p","b",2,false),c=item("p","c",3,false);
        ShelfSelection.Order order=new ShelfSelection.Order();
        order.save(Arrays.asList(a,b,c));
        Show freshB=item("p","b",9,false),d=item("p","d",4,false);
        List<Show> items=new ArrayList<>(Arrays.asList(d,c,freshB));
        order.restore(items);
        assertEquals(Arrays.asList(freshB,c,d),items);
        order.clear();
        Collections.reverse(items);order.restore(items);
        assertEquals(Arrays.asList(d,c,freshB),items);
    }
    @Test public void oneKeyGestureProducesOnlyOneAction(){
        ShelfSelection.Press press=new ShelfSelection.Press();
        press.down(23,50,true);
        assertEquals(ShelfSelection.Press.SHORT,press.up(23,100));
        assertEquals(ShelfSelection.Press.NONE,press.up(23,101));
        press.down(23,200,true);
        assertEquals(ShelfSelection.Press.LONG,press.up(23,800));
        assertEquals(ShelfSelection.Press.NONE,press.up(23,900));
        press.down(23,1000,true);
        press.repeat(23);
        assertEquals(ShelfSelection.Press.LONG,press.up(23,1300));
        press.down(23,1400,false);
        assertEquals(ShelfSelection.Press.SHORT,press.up(23,2400));
        press.down(23,2500,true);press.cancel();
        assertEquals(ShelfSelection.Press.NONE,press.up(23,3200));
    }
}
