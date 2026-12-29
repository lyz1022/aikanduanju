package cn.aikanduanju.tv;

import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class EpisodePagesTest {
    @Test public void seasonTileKeepsCountMeaningWithoutCuttingThroughGapMetadata(){
        assertEquals("共151集",EpisodePages.seasonTile("共 151 集 · 缺 1 集"));
        assertEquals("现有150集",EpisodePages.seasonTile("现有 150 集 · 长视频"));
        assertEquals("长视频",EpisodePages.seasonTile("长视频"));
    }
    private static JSONObject series(int total)throws Exception{
        return new JSONObject().put("source","red").put("seriesId","story").put("total",total);
    }
    private static JSONObject episode(int number)throws Exception{
        return new JSONObject().put("id","ep"+number).put("number",number).put("status","ready")
            .put("file","/api/downloads/story/episodes/"+number);
    }
    private static JSONObject movie()throws Exception{
        return new JSONObject().put("id","merged").put("file","/api/downloads/story/file");
    }
    @Test public void playingFocusAndConfirmedHoleRemainDistinctAcrossShortPages()throws Exception{
        JSONObject info=series(151).put("season",1);
        JSONArray episodes=new JSONArray();
        for(int i=1;i<=151;i++)if(i!=4)episodes.put(episode(i));
        Library.Season season=new Library.Season(info);
        Library.Detail detail=new Library.Detail(info.put("episodes",episodes));
        assertEquals("共 151 集 · 缺 1 集",EpisodePages.count(season,detail));
        EpisodePages.Grid grid=new EpisodePages.Grid(season,detail,30);
        EpisodePages.Memory memory=new EpisodePages.Memory();
        Library.Episode playing=detail.episodes.get(0);
        int third=detail.index("ep3");
        assertEquals("4 暂缺",grid.missing(3));
        assertEquals(-1,grid.index(3));
        int fifth=memory.move(grid,third,1,true,false,3);
        assertEquals("ep5",detail.episodes.get(fifth).id);
        assertEquals(third,memory.move(grid,fifth,-1,true,false,3));
        int selected=detail.index("ep124");
        int last=memory.move(grid,selected,1,false,true,3);
        assertEquals("ep151",detail.episodes.get(last).id);
        assertEquals(selected,memory.move(grid,last,-1,false,true,3));
        assertEquals("第 1 季  第 1 集",PlayerMenus.episodeLabel(season,playing));
        assertEquals(0,season.lastPlayed);
    }
    @Test public void aPartialCatalogueNeverCountsOrFillsSuspectedGaps()throws Exception{
        JSONObject info=series(151).put("episodes",new JSONArray().put(episode(1)).put(episode(5)));
        Library.Season season=new Library.Season(info);
        Library.Detail partial=new Library.Detail(info,false,true);
        assertEquals("现有 2 集",EpisodePages.count(season,partial));
        assertEquals(2,new EpisodePages.Grid(season,partial,30).size());
        assertEquals("第 1 集",PlayerMenus.episodeLabel(season,partial.episodes.get(0)));
        Library.Detail pending=new Library.Detail(info.put("orderPending",true));
        assertEquals("现有 2 集",EpisodePages.count(season,pending));
        assertEquals(2,new EpisodePages.Grid(season,pending,30).size());
    }
    @Test public void onlyInteriorNumbersCountAndMergedVideoIsNotAnEpisode()throws Exception{
        JSONObject info=series(35).put("merged",movie());
        Library.Season season=new Library.Season(info);
        assertEquals("长视频",EpisodePages.count(season,new Library.Detail(info)));
        JSONArray episodes=new JSONArray().put(episode(51)).put(episode(52));
        Library.Detail tail=new Library.Detail(info.put("episodes",episodes));
        assertEquals("现有 2 集 · 长视频",EpisodePages.count(season,tail));
        episodes.put(episode(83)).put(episode(84)).put(episode(85));
        Library.Detail detail=new Library.Detail(info);
        EpisodePages.Grid grid=new EpisodePages.Grid(season,detail,30);
        assertEquals("共 35 集 · 缺 30 集 · 长视频",EpisodePages.count(season,detail));
        assertEquals("53–82 暂缺",grid.missing(2));
        assertEquals(7,grid.size());
        assertEquals("长视频",grid.name(6));
        episodes.put(episode(84).put("id","alt"));
        assertFalse(EpisodePages.count(season,new Library.Detail(info)).contains("缺"));
    }
    @Test public void refreshRetainsThePlayingEpisodeOnlyForAnExactIdAndNumber()throws Exception{
        Library.Episode current=new Library.Episode(episode(5).put("pos",3).put("dur",35),false);
        JSONObject info=series(5).put("episodes",new JSONArray().put(episode(1)).put(episode(5)));
        assertEquals(1,PlayerMenus.playingIndex(new Library.Detail(info),current));
        info.put("episodes",new JSONArray().put(episode(5).put("id","other")));
        assertEquals(-1,PlayerMenus.playingIndex(new Library.Detail(info),current));
        info.put("episodes",new JSONArray().put(episode(6).put("id","ep5")));
        assertEquals(-1,PlayerMenus.playingIndex(new Library.Detail(info),current));
        assertEquals(3000,PlayerMenus.startPosition(current,null,false));
        assertEquals(4500,PlayerMenus.startPosition(current,4500L,false));
        assertEquals(0,PlayerMenus.startPosition(current,4500L,true));
        assertEquals(3000,current.position);
    }
}
