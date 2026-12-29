package cn.aikanduanju.tv;

import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class DetailTest {
    @Test public void onlineCardOwnsOneSeasonEvenAfterSortingAndWatchingAnother() throws Exception {
        Library.Season hero=new Library.Season(row("11",113).put("title","示例第十一季").put("season",11)
            .put("cover","/api/tv/asset/eleven.jpg"),true);
        Library.Show card=Library.Show.online(hero);
        Library.Season first=new Library.Season(row("1",100).put("season",1),true);
        Library.Show opened=card.forDetail(hero);
        opened.seasons.add(0,first);
        assertSame(hero,card.latest());
        new Library.Detail(new JSONObject().put("title","示例第一季").put("cover","/api/tv/asset/first.jpg")
            .put("wide","https://outside.invalid/image.jpg"),true).apply(first,false);
        first.lastPlayed=9;
        assertEquals("示例第一季",opened.titleFor(first));
        assertEquals("/api/tv/asset/first.jpg",first.poster);
        assertTrue(first.wide.isEmpty());
        assertEquals("示例第十一季",opened.titleFor(hero));
        assertEquals(1,card.seasons.size());
        assertSame(hero,card.latest());
        assertEquals(11,card.forDetail(card.latest()).latest().number);
        assertEquals("/api/tv/asset/eleven.jpg",hero.poster);
        Library.Show recent=Library.Show.online(first);
        assertEquals(first.key(),recent.key);
        assertSame(first,recent.latest());
        assertFalse(card.key.equals(recent.key));
        Library.Show local=new Library.Show("group","合辑");
        Library.Season part=new Library.Season(row("local",3));
        local.seasons.add(part);
        Library.Show openedLocal=local.forDetail(part);
        openedLocal.seasons.add(first);
        assertSame(part,openedLocal.seasons.get(0));
        assertEquals(1,local.seasons.size());
        assertEquals("合辑",local.titleFor(part));
    }
    @Test public void pickerLabelsUseActualNumbersAndHandlePartialPages()throws Exception{
        Library.Season season=new Library.Season(row("long",812));
        EpisodePages.Grid list=new EpisodePages.Grid(season,data(812,2),30);
        assertEquals("1–30 集",list.range(0));
        assertEquals(29,list.playable(0));
        assertEquals("31–60 集",list.range(1));
        assertEquals("811–812 集",list.range(27));
        assertEquals("",EpisodePages.count(season,data(0,0)));
        assertEquals("共 30 集",EpisodePages.count(new Library.Season(row("a",30)),data(30,0)));
        assertEquals("现有 30 集",EpisodePages.count(new Library.Season(row("a",0)),data(30,0)));
        assertEquals("现有 30 集",EpisodePages.count(new Library.Season(row("a",20)),data(30,0)));
        assertEquals("共 5 集 · 缺 1 集",EpisodePages.count(new Library.Season(row("a",5)),data(5,4)));
        Library.Detail movie=new Library.Detail(new JSONObject()
            .put("merged",new JSONObject().put("id","merged").put("file","/api/downloads/abc/file")));
        assertEquals("长视频",new EpisodePages.Grid(season,movie,30).range(0));
    }
    @Test public void aMissingEpisodeOnPageOneDoesNotReplacePageSixMetadata()throws Exception{
        EpisodePages.Grid grid=new EpisodePages.Grid(new Library.Season(row("a",151)),data(151,4),30);
        assertEquals(4,grid.gap(0));
        assertEquals(0,grid.gap(149));
        Remote.PageMemory tags=new Remote.PageMemory();
        assertEquals(98,tags.move(79,1,99,20));
        assertEquals(79,tags.move(98,-1,99,20));
    }
    @Test public void episodeLabelsPreserveTheNameUsedByProgress()throws Exception{
        Library.Episode movie=new Library.Episode(new JSONObject().put("id","merged"),true);
        assertEquals("长视频",movie.displayName());
        assertEquals("合并长视频",movie.name);
        Library.Episode part=new Library.Episode(episode(8),false);
        assertEquals("第 8 集",part.displayName());
        assertEquals(part.name,part.displayName());
    }
    @Test public void crossSeasonProgressSurvivesReentryWithoutPublishingOldMarks()throws Exception{
        java.util.Map<String,Library.Season> local=new java.util.HashMap<>();
        java.util.Map<String,Library.Show> recent=new java.util.HashMap<>();
        Library.Season a=new Library.Season(row("a",1),true),b=new Library.Season(row("b",2),true);
        Library.Season disk=new Library.Season(row("a",1));
        local.put(disk.key(),disk);
        Library.Show visit=Library.Show.online(a);
        visit.seasons.add(b);
        Library.VisitHistory session=new Library.VisitHistory(visit);
        a.resumeId="e1";a.lastPlayed=41;a.resumeMs=18000;
        b.resumeId="e2";b.lastPlayed=42;b.resumeMs=22000;
        session.publish(local,recent);
        assertEquals(18000,disk.resumeMs);
        assertEquals(1,recent.size());
        Library.Season fresh=new Library.Season(row("b",2),true);
        Library.VisitHistory.restore(fresh,local,recent);
        assertEquals(22000,fresh.resumeMs);
        assertEquals("e2",fresh.resumeId);
        Library.Season old=new Library.Season(row("b",2),true);
        old.lastPlayed=8;
        new Library.VisitHistory(Library.Show.online(old)).publish(local,recent);
        assertSame(b,recent.get(b.key()).latest());
        Library.Season foreign=new Library.Season(row("b",2).put("source","different"),true);
        Library.VisitHistory.restore(foreign,local,recent);
        assertEquals(0,foreign.lastPlayed);
        disk.lastPlayed=73;disk.resumeMs=29000;
        session.publish(local,recent);
        assertEquals(29000,disk.resumeMs);
    }
    @Test public void rangeFocusCrossesWindowsAndCanReachTheLastPartialRow(){
        int batch=EpisodePages.RANGE_BATCH,cols=EpisodePages.RANGE_COLUMNS;
        assertEquals(16,PlayerSeek.move(14,35,1,false,false,cols,batch));
        assertEquals(14,PlayerSeek.move(16,35,-1,false,false,cols,batch));
        assertEquals(34,PlayerSeek.move(30,35,1,false,true,cols,batch));
        assertEquals(34,PlayerSeek.move(34,35,1,true,false,cols,batch));
        assertEquals(32,PlayerSeek.move(34,35,-1,false,false,cols,batch));
    }
    private JSONObject row(String id,int total)throws JSONException{
        return new JSONObject().put("source","local").put("seriesId",id).put("total",total);
    }
    private JSONObject history(String id,double position)throws JSONException{
        return new JSONObject().put("id",id).put("at",23).put("pos",position).put("dur",120.5);
    }
    private JSONObject episode(int n)throws JSONException{
        return new JSONObject().put("id","e"+n).put("number",n).put("status","ready")
            .put("file","/api/downloads/abc/episodes/"+(n-1));
    }
    private Library.Detail data(int total,int skip)throws JSONException{
        JSONArray episodes=new JSONArray();
        for(int n=1;n<=total;n++)if(n!=skip)episodes.put(episode(n));
        return new Library.Detail(new JSONObject().put("episodes",episodes));
    }
    @Test public void onlyTheRequestedEpisodeCanBlockAConfirmedResume()throws Exception{
        Library.Season season=new Library.Season(row("yun",151).put("resume",history("e1",3)));
        Library.Detail available=data(151,4);
        available.apply(season,false);
        assertEquals(150,available.numbered);
        assertEquals(0,available.primary(season));
        assertEquals(3000,available.episodes.get(0).resume());
        Library.Season completed=new Library.Season(row("yun",151).put("resume",history("e1",120)));
        available.apply(completed,false);
        assertEquals(1,available.primary(completed));
        Library.Season beforeGap=new Library.Season(row("yun",151).put("resume",history("e3",120)));
        available.apply(beforeGap,false);
        assertEquals(-1,available.primary(beforeGap));
        assertEquals(-1,available.next(2));
    }
    @Test public void disabledPositionsNeverBecomeEpisodesOrChangePlaybackIds()throws Exception{
        for(boolean online:new boolean[]{false,true}){
            JSONObject info=row("story",5).put("resume",history("e5",12));
            JSONArray episodes=new JSONArray();
            for(int i=1;i<=5;i++)episodes.put(episode(i).put("available",i!=4).put("status",i==4?"pending":"ready"));
            Library.Season season=new Library.Season(info,online);
            Library.Detail detail=new Library.Detail(info.put("episodes",episodes),online);
            detail.apply(season,false);
            Library.Episode fifth=detail.episodes.get(3);
            DetailCursor cursor=new DetailCursor();
            cursor.enter(season,detail);
            EpisodePages.Grid grid=cursor.grid;
            assertEquals(4,detail.numbered);
            assertEquals(5,grid.size());
            assertEquals(-1,grid.index(3));
            assertEquals("4 暂缺",grid.missing(3));
            assertEquals("第 4 集",grid.name(3));
            assertEquals(4,grid.gap(2));
            assertEquals(4,grid.gap(3));
            assertEquals(3,cursor.selected);
            assertEquals(4,cursor.offset());
            cursor.step(-1,true,false);
            assertEquals(2,cursor.selected);
            assertEquals(-1,detail.next(cursor.selected));
            cursor.step(1,true,false);
            assertSame(fifth,detail.episodes.get(cursor.selected));
            assertEquals("e5",fifth.id);
            assertEquals(online?"":"/api/downloads/abc/episodes/4",fifth.file);
            assertEquals(12000,fifth.position);
            assertEquals(3,detail.saved(season));
            assertEquals(4,detail.episodes.size());
        }
    }
    @Test public void onlyPositiveInteriorHolesInAnOrderedSeasonAreShown()throws Exception{
        JSONObject info=row("later",200).put("season",3).put("gaps",4);
        JSONArray episodes=new JSONArray().put(episode(50).put("status","queued"))
            .put(episode(51)).put(episode(52)).put(episode(53).put("status","queued"));
        info.put("episodes",episodes).put("merged",new JSONObject().put("id","merged").put("file","/api/downloads/abc/file"));
        Library.Season season=new Library.Season(info);
        EpisodePages.Grid grid=new EpisodePages.Grid(season,new Library.Detail(info),30);
        assertEquals(3,grid.size());
        assertEquals(51,grid.number(0));
        assertEquals(0,grid.gap(0));
        assertEquals(0,grid.gap(1));
        assertEquals("长视频",grid.name(2));
        assertEquals("51 至长视频",grid.range(0));
        episodes.put(episode(54));
        grid=new EpisodePages.Grid(season,new Library.Detail(info),30);
        assertEquals(5,grid.size());
        assertEquals("53 暂缺",grid.missing(2));
        assertEquals(53,grid.gap(1));
        assertEquals(0,grid.gap(3));
        assertEquals("长视频",grid.name(4));
        for(String flag:new String[]{"orderPending","orderChanged","orderWatch"}){
            grid=new EpisodePages.Grid(season,new Library.Detail(info.put(flag,true)),30);
            assertEquals(4,grid.size());
            assertEquals(0,grid.gap(1));
            info.remove(flag);
        }
        Library.Season waiting=new Library.Season(info.put("triage",new JSONObject().put("kind","wait")));
        grid=new EpisodePages.Grid(waiting,new Library.Detail(info),30);
        assertEquals(4,grid.size());
        assertEquals(0,grid.gap(1));
        episodes.put(episode(52).put("id","different"));
        grid=new EpisodePages.Grid(season,new Library.Detail(info),30);
        assertEquals(5,grid.size());
        assertEquals(0,grid.gap(1));
        assertEquals(52,grid.number(2));
        assertEquals(54,grid.number(3));
    }
    @Test public void sparseNumbersCannotAllocateEmptyPagesOrLoseTheMergedVideo()throws Exception{
        JSONObject info=row("sparse",Integer.MAX_VALUE).put("episodes",
            new JSONArray().put(episode(1)).put(episode(Integer.MAX_VALUE)))
            .put("merged",new JSONObject().put("id","merged").put("file","/api/downloads/abc/file"));
        Library.Detail data=new Library.Detail(info);
        EpisodePages.Grid grid=new EpisodePages.Grid(new Library.Season(info),data,30);
        assertEquals(4,grid.size());
        assertEquals(1,grid.pages());
        assertEquals(3,grid.playable(0));
        assertEquals("第 2–2147483646 集",grid.name(1));
        assertEquals(-1,grid.index(1));
        assertEquals(Integer.MAX_VALUE,grid.number(2));
        assertEquals(2,grid.index(3));
        assertEquals(0,grid.number(3));
        assertEquals(1,new EpisodePages.Memory().move(grid,0,1,true,false,3));
    }
    @Test public void verticalMovesSkipDisabledRowsAndStillReachTheToolbar()throws Exception{
        JSONObject info=row("sparse",40);
        JSONArray episodes=new JSONArray();
        for(int n=1;n<=40;n++)if(n<=27||n>=37)episodes.put(episode(n));
        Library.Detail detail=new Library.Detail(info.put("episodes",episodes));
        EpisodePages.Grid grid=new EpisodePages.Grid(new Library.Season(info),detail,30);
        assertEquals("1–30 集",grid.range(0));
        assertEquals("31–40 集",grid.range(1));
        assertEquals(27,grid.firstIndex(1));
        assertEquals(4,grid.playable(1));
        for(int columns:new int[]{3,6}){
            EpisodePages.Memory memory=new EpisodePages.Memory();
            int next=memory.move(grid,25,1,false,false,columns);
            assertEquals(38,detail.episodes.get(next).number);
            assertTrue(grid.top(next,columns));
            assertEquals(next,memory.move(grid,next,-1,false,false,columns));
            assertEquals(25,memory.move(grid,next,-1,false,true,columns));
            assertEquals(27,new EpisodePages.Memory().choose(grid,25,1));
        }
        grid=new EpisodePages.Grid(new Library.Season(info),data(12,8),30);
        EpisodePages.Memory memory=new EpisodePages.Memory();
        assertEquals(9,grid.number(grid.slot(memory.move(grid,1,1,false,false,6))));
        assertEquals(9,grid.number(grid.slot(memory.move(grid,4,1,false,false,3))));
    }
    @Test public void shortLastPageRestoresRealIdAcrossSeasonsAndRangeJumps()throws Exception{
        Library.Season first=new Library.Season(row("series",151).put("season",1));
        Library.Season second=new Library.Season(row("series",151).put("season",2));
        DetailCursor cursor=new DetailCursor();
        cursor.enter(first,data(151,4));
        cursor.selected=cursor.data.index("e124");
        cursor.step(1,false,true);
        assertEquals("e151",cursor.data.episodes.get(cursor.selected).id);
        assertEquals(5,cursor.page());
        cursor.enter(second,data(151,0));
        assertEquals(0,cursor.selected);
        cursor.selected=139;
        cursor.choose(5);
        cursor.choose(4);
        assertEquals(139,cursor.selected);
        cursor.enter(first,data(151,0));
        assertEquals(150,cursor.selected);
        cursor.step(-1,false,true);
        assertEquals(123,cursor.selected);
        assertEquals(3,cursor.offset());
        cursor.choose(5);
        cursor.choose(4);
        assertEquals(123,cursor.selected);
        cursor.choose(5);
        cursor.enter(second,data(151,0));
        cursor.enter(first,data(151,124));
        cursor.step(-1,false,true);
        assertEquals("e121",cursor.data.episodes.get(cursor.selected).id);
        assertEquals(0,first.lastPlayed);
        assertEquals(0,second.lastPlayed);
    }
    @Test public void shortMenuWindowsRestoreTheirOwnRows(){
        for(int batch:new int[]{16,18,20,36}){
            Remote.PageMemory window=new Remote.PageMemory();
            int count=2*batch+1,original=batch+7;
            assertEquals(count-1,window.move(original,1,count,batch));
            assertEquals(count-1,window.move(count-1,1,count,batch));
            assertEquals(original,window.move(count-1,-1,count,batch));
            assertEquals(batch,new Remote.PageMemory().move(count-1,-1,count,batch));
        }
    }
    @Test public void newestSeasonAndEventDoNotUsePlaybackTime()throws Exception{
        Library.Show show=new Library.Show("group","剧");
        Library.Season watched=new Library.Season(row("1",2).put("resume",history("e1",39)).put("addedAt",10));
        Library.Season updated=new Library.Season(row("2",3).put("contentUpdatedAt",20).put("downloadedAt",11));
        show.seasons.add(watched);
        show.seasons.add(updated);
        assertSame(watched,show.latest());
        assertSame(updated,show.updatedSeason());
        assertEquals(show.latestUpdate(),updated.updated);
        assertEquals("内容更新",updated.changeLabel);
        assertEquals("入库",watched.changeLabel);
        assertEquals("下载完成",new Library.Season(row("3",3).put("downloadedAt",20)).changeLabel);
        assertEquals("最近变动",new Library.Season(row("4",3).put("addedAt",13).put("downloadedAt",13)).changeLabel);
        assertEquals("",new Library.Season(row("5",3).put("updatedAt",100)).changeLabel);
    }
    @Test public void durationAndSeenAreBoundToAuthorizedIndividualEpisodes()throws Exception{
        JSONObject info=row("1",3).put("resume",history("e2",39.25));
        Library.Season season=new Library.Season(info);
        assertEquals(120500,season.resumeDurationMs);
        Library.Detail detail=new Library.Detail(info.put("episodes",new JSONArray()
            .put(episode(1)).put(episode(2)).put(episode(3).put("dur",40.3).put("pos",39))));
        detail.apply(season,false);
        assertEquals(1,detail.saved(season));
        assertEquals(1,detail.primary(season));
        assertEquals(39250,detail.episodes.get(1).position);
        assertEquals(120500,detail.episodes.get(1).durationMs);
        assertFalse(detail.episodes.get(0).complete);
        assertEquals(0,detail.episodes.get(0).durationMs);
        assertTrue(detail.episodes.get(2).complete);
        assertEquals(40300,detail.episodes.get(2).durationMs);
        assertEquals(0,detail.episodes.get(2).resume());
        Library.Season copy=new Library.Season(row("1",3));
        copy.copyResume(season);
        assertEquals(120500,copy.resumeDurationMs);
    }
    @Test public void guestUsesOnlyTheLocalJournalAndRejectsForeignHistory()throws Exception{
        Library.Season season=new Library.Season(row("1",2));
        JSONObject mark=history("1",31).put("source","other").put("episodeId","e2");
        season.apply(mark);
        assertEquals(0,season.resumeDurationMs);
        season.apply(mark.put("source","local"));
        assertEquals(120500,season.resumeDurationMs);
        Library.Detail detail=new Library.Detail(row("1",2).put("episodes",new JSONArray()
            .put(episode(1).put("at",99).put("pos",19).put("dur",20).put("seen",true))
            .put(episode(2).put("at",98).put("pos",45).put("dur",80))));
        detail.apply(season,true);
        Library.Episode first=detail.episodes.get(0),second=detail.episodes.get(1);
        assertEquals(0,first.when);assertEquals(0,first.position);assertEquals(0,first.durationMs);
        assertFalse(first.complete);
        assertEquals(120500,second.durationMs);assertEquals(31000,second.resume());
        assertEquals(1,detail.continuation(season));
    }
    @Test public void anOlderShelfCanReceiveDurationOnlyFromTheSameHistoryMark()throws Exception{
        JSONObject mark=history("e2",31);
        mark.remove("dur");
        Library.Season season=new Library.Season(row("1",2).put("resume",mark));
        assertEquals(0,season.resumeDurationMs);
        JSONObject history=history("1",31).put("source","local").put("episodeId","e1");
        season.apply(history);
        assertEquals(0,season.resumeDurationMs);
        season.apply(history.put("episodeId","e2"));
        assertEquals(120500,season.resumeDurationMs);
    }
    @Test public void missingEpisodeAfterCompletionDoesNotReplayOrSkipAhead()throws Exception{
        Library.Season season=new Library.Season(row("1",42).put("resume",history("e18",120)));
        Library.Detail gap=data(42,19);
        gap.apply(season,false);
        assertEquals(17,gap.saved(season));
        assertEquals(-1,gap.continuation(season));
        assertEquals(-1,gap.primary(season));
        assertEquals(19,gap.gap(season,17));
        assertEquals(19,gap.gap(season,18));
        assertEquals(20,gap.episodes.get(DetailCursor.move(17,1,41,30)).number);
        assertEquals(0,gap.episodes.get(17).resume());
        Library.Detail full=data(42,0);
        full.apply(season,false);
        assertEquals(18,full.primary(season));
        assertEquals(18,full.continuation(season));
        assertEquals(31,data(42,31).gap(season,30));
    }
    @Test public void staleOrMalformedHistoryNeverStartsTheFirstEpisode()throws Exception{
        Library.Detail detail=data(4,0);
        for(JSONObject bad:new JSONObject[]{history("gone",10),history("e3",200),history("e3",5).put("dur",-1)}){
            Library.Season season=new Library.Season(row("1",4).put("resume",bad));
            detail.apply(season,false);
            assertTrue(detail.missingHistory(season));
            assertEquals(-1,detail.primary(season));
            assertEquals(-1,detail.continuation(season));
        }
        Library.Season season=new Library.Season(row("1",4));
        assertEquals(0,detail.primary(season));
        season.apply(history("1",123).put("source","local").put("episodeId","e4"));
        assertEquals(0,season.resumeDurationMs);
        assertEquals(-1,detail.primary(season));
    }
    @Test public void endAndUncertainOrderingNeedExplicitSelection()throws Exception{
        Library.Season season=new Library.Season(row("1",2).put("resume",history("e2",120)));
        Library.Detail detail=data(2,0);
        detail.apply(season,false);
        assertEquals(-1,detail.primary(season));
        assertFalse(detail.missingHistory(season));
        JSONObject info=row("2",2).put("episodes",new JSONArray().put(episode(1)).put(episode(2)));
        Library.Season fresh=new Library.Season(info);
        assertEquals(-1,new Library.Detail(info.put("orderPending",true)).primary(fresh));
        assertEquals(-1,data(0,0).primary(fresh));
        assertEquals(-1,data(2,1).primary(fresh));
        assertEquals(0,data(2,2).primary(fresh));
        info.put("orderPending",false).put("merged",new JSONObject().put("id","merged").put("file","/api/downloads/m/file"));
        Library.Detail merged=new Library.Detail(info);
        assertEquals(2,merged.numbered);
        assertEquals(3,merged.episodes.size());
        assertEquals(0,merged.primary(fresh));
        assertEquals(-1,merged.next(1));
    }
    @Test public void aSeasonCanContinueSeriesNumberingWithoutAnInventedLeadingGap()throws Exception{
        JSONObject info=row("2",3).put("episodes",new JSONArray().put(episode(51)).put(episode(52)).put(episode(53)));
        Library.Season season=new Library.Season(info);
        Library.Detail detail=new Library.Detail(info);
        assertEquals(0,detail.gap(season,0));
        assertEquals(-1,detail.primary(season));
        assertEquals(51,detail.episodes.get(0).number);
    }
    @Test public void eachSeasonRemembersTheEpisodeIdAcrossChanges()throws Exception{
        Library.Season first=new Library.Season(row("1",42)),second=new Library.Season(row("2",42));
        DetailCursor cursor=new DetailCursor();
        cursor.enter(first,data(42,0));cursor.selected=30;
        cursor.enter(second,data(42,0));cursor.selected=22;
        cursor.enter(first,data(42,1));
        assertEquals(29,cursor.selected);
        assertEquals("e31",cursor.data.episodes.get(cursor.selected).id);
        cursor.enter(second,data(42,0));assertEquals(22,cursor.selected);
        cursor.enter(first,data(42,31));assertEquals(0,cursor.selected);
        cursor.enter(second,data(0,0));assertEquals(0,cursor.pages());
        assertEquals("暂无可播分集",cursor.countFor(second));
        assertEquals("共 42 集 · 缺 1 集",cursor.countFor(first));
        assertEquals("共 11 集",cursor.countFor(new Library.Season(row("3",11),true)));
        assertEquals("查看分集",cursor.countFor(new Library.Season(row("4",0),true)));
        assertEquals(0,first.lastPlayed);assertEquals(0,second.lastPlayed);
    }
    @Test public void numericJumpUsesOneBasedPagesAndConfirmationOnlyMovesTheCursor()throws Exception{
        DetailCursor cursor=new DetailCursor();
        cursor.enter(new Library.Season(row("1",1000)),data(1000,0));
        assertEquals(34,cursor.pages());
        cursor.selected=17;cursor.choose(0);assertEquals(17,cursor.selected);
        String digits=EpisodePages.append("",3,34);
        assertEquals(2,EpisodePages.page(digits,34));
        digits=EpisodePages.append(digits,5,34);
        assertEquals(-1,EpisodePages.page(digits,34));
        cursor.choose(EpisodePages.page(digits,34));assertEquals(17,cursor.selected);
        digits=EpisodePages.append(EpisodePages.erase(digits),4,34);
        assertEquals(33,EpisodePages.page(digits,34));
        cursor.choose(EpisodePages.page(digits,34));
        assertEquals(991,cursor.data.episodes.get(cursor.selected).number);
        assertEquals(0,cursor.season.lastPlayed);
        assertEquals(999,DetailCursor.move(998,1,1000,30));
        assertEquals(999,DetailCursor.move(999,1,1000,30));
        assertEquals(995,DetailCursor.move(995,6,1000,30));
        assertEquals(999,Remote.page(986,1,1000,30));
        assertEquals(-1,EpisodePages.page("0",34));
        assertEquals(-1,EpisodePages.page("",34));
        assertEquals(-1,EpisodePages.page("9999999999",34));
        assertEquals("",EpisodePages.erase(EpisodePages.erase(digits)));
    }
}
