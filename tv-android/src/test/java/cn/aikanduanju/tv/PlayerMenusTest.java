package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;

public class PlayerMenusTest {
    @Test public void drawerContentLeavesFivePercentOnEachScreenEdge(){
        assertTrue(PlayerMenus.RAIL_X+234<=960-48);
        assertTrue(PlayerMenus.GRID_TOP+9*PlayerMenus.ROW_STEP+32<=472);
        assertTrue(PlayerMenus.PAGE_LABEL_Y+18<=540-27);
        assertTrue(540/2+PlayerMenus.LEFT*9/32<465);
    }
    @Test public void aPassivePauseIndicatorIsOnlyValidForAReadyPausedVideo(){
        assertEquals(PlayerMenus.Playback.PAUSED,PlayerMenus.playback(false,false,true,false));
        assertEquals(PlayerMenus.Playback.PLAYING,PlayerMenus.playback(false,false,true,true));
        for(boolean play:new boolean[]{true,false}){
            assertEquals(PlayerMenus.Playback.BUFFERING,PlayerMenus.playback(false,false,false,play));
            assertEquals(PlayerMenus.Playback.ENDED,PlayerMenus.playback(false,true,false,play));
            assertEquals(PlayerMenus.Playback.ERROR,PlayerMenus.playback(true,false,true,play));
        }
    }
    @Test public void retryFocusDoesNotReplaceCurrentEpisodeOrSeasonTools(){
        PlayerMenus picker=new PlayerMenus();
        picker.open();
        picker.focusTool(2,4,true,true);
        assertEquals(2,picker.toolSlot(4,true,true));
        picker.focusTool(3,4,true,true);
        picker.focusTool(9,4,true,true);
        assertEquals(3,picker.toolSlot(4,true,true));
        assertEquals(0,picker.toolSlot(3,true,false));
        picker.focusTool(0,2,false,true);
        assertEquals(0,picker.toolSlot(2,false,true));
    }
    @Test public void anUnpublishedTailAndUnknownSeasonLengthDoNotAnnounceASeasonFinish(){
        assertEquals("等待第 4 集更新",PlayerMenus.barrier(3,5,15,true,false,false,false));
        assertEquals("本集已播完",PlayerMenus.barrier(12,0,0,false,false,false,true));
    }
    @Test public void onlyDrawersAndEndPanelsReserveSpaceAroundTheVideo(){
        for(int width:new int[]{960,1280,1920,3840}){
            int height=width*9/16;
            for(PlayerMenus.Area area:PlayerMenus.Area.values()){
                PlayerMenus.Frame frame=new PlayerMenus.Frame(area,width,height);
                if(area==PlayerMenus.Area.DRAWER){
                    assertEquals(0,frame.left);
                    assertEquals(Math.round(width*660/960f),frame.width);
                    assertEquals((height-frame.height)/2,frame.top);
                }else if(area==PlayerMenus.Area.END){
                    assertEquals(0,frame.top);
                    assertEquals((width-frame.width)/2,frame.left);
                    assertEquals(Math.round(height*332/540f),frame.height);
                }else{
                    assertEquals(0,frame.top);
                    assertEquals(0,frame.left);
                    assertEquals(width,frame.width);
                    assertEquals(height,frame.height);
                    assertEquals(1f,frame.scale,0f);
                }
                for(float ratio:new float[]{9f/16,16f/9,4f/3,2.4f}){
                    int[] size=frame.surface(ratio,1080,1920,0,1f);
                    assertTrue(size[0]<=frame.width&&size[1]<=frame.height);
                    assertEquals(ratio,(float)size[0]/size[1],.01f);
                }
            }
        }
    }

    @Test public void openingDrawersAndEndPanelsKeepsTheSelectedCropRatioAndZoom(){
        PlayerMenus.Frame full=new PlayerMenus.Frame(PlayerMenus.Area.FULL,1920,1080);
        for(int mode=0;mode<7;mode++)for(float zoom:new float[]{1f,1.1f,3f}){
            int[] before=full.surface(9f/16,1080,1920,mode,zoom);
            for(PlayerMenus.Area area:PlayerMenus.Area.values()){
                PlayerMenus.Frame frame=new PlayerMenus.Frame(area,1920,1080);
                int[] resized=frame.surface(9f/16,1080,1920,mode,zoom);
                assertEquals(before[0]*frame.scale,resized[0],2);
                assertEquals(before[1]*frame.scale,resized[1],3);
            }
            assertArrayEquals(before,full.surface(9f/16,1080,1920,mode,zoom));
        }
        assertArrayEquals(new int[]{1080,1920},full.surface(9f/16,1080,1920,3,1f));
        assertArrayEquals(new int[]{1920,1080},full.surface(9f/16,1080,1920,2,1f));
        assertArrayEquals(new int[]{1440,1080},full.surface(9f/16,1080,1920,6,1f));
    }

    @Test public void firstRowReturnsToLastToolEvenWithoutActivatingIt(){
        PlayerMenus picker=new PlayerMenus();
        picker.open();
        assertEquals(0,picker.toolSlot(3,true));
        picker.focusTool(1,3,true);
        picker.focusTool(5,3,true);
        assertEquals(1,picker.toolSlot(3,true));
        assertEquals(0,picker.toolSlot(2,false));
        assertEquals(0,picker.toolSlot(2,true));
        picker.focusTool(2,3,true);
        assertEquals(1,picker.toolSlot(2,false));
        assertEquals(1,picker.toolSlot(2,true));
        assertEquals(0,picker.toolSlot(1,false));
    }

    @Test public void visitKeepsStableEpisodeIdsPerSeasonUntilLocateOrReopen(){
        PlayerMenus picker=new PlayerMenus();
        picker.open();
        picker.remember("one","episode-33");
        picker.remember("two","episode-14");
        assertEquals("episode-33",picker.cursor("one"));
        assertEquals("episode-14",picker.cursor("two"));
        picker.open();
        assertNull(picker.cursor("one"));
        assertNull(picker.cursor("two"));
    }

    @Test public void endFocusFollowsOriginOrOffersTheNextPlayableEpisode(){
        assertEquals(2,PlayerMenus.endSlot(PlayerMenus.Entry.DEFAULT,true,true));
        assertEquals(0,PlayerMenus.endSlot(PlayerMenus.Entry.DEFAULT,true,false));
        assertEquals(0,PlayerMenus.endSlot(PlayerMenus.Entry.DEFAULT,false,false));
        assertEquals(1,PlayerMenus.endSlot(PlayerMenus.Entry.EPISODES,true,true));
        assertEquals(3,PlayerMenus.endSlot(PlayerMenus.Entry.SETTINGS,true,true));
        assertEquals(2,PlayerMenus.endSlot(PlayerMenus.Entry.SETTINGS,true,false));
        assertEquals(1,PlayerMenus.endSlot(PlayerMenus.Entry.SETTINGS,false,false));
    }

    @Test public void gapReasonsDistinguishMissingEpisodesAndUnverifiedOrder(){
        assertEquals("第 19 集暂缺",PlayerMenus.barrier(18,20,25,false,false,false,false));
        assertEquals("第 19 集暂不可播",PlayerMenus.barrier(18,0,25,false,false,false,false));
        assertEquals("等待第 19 集更新",PlayerMenus.barrier(18,0,25,true,false,false,false));
        assertEquals("请手动选集",PlayerMenus.barrier(18,19,25,false,true,false,false));
        assertEquals("集号重复，请手动选集",PlayerMenus.barrier(18,19,25,false,false,true,false));
        String open=PlayerMenus.barrier(18,19,25,false,false,false,false);
        assertEquals("",open);
        assertEquals("本集已播完，连播已关闭",PlayerMenus.ending(open,false));
        assertEquals("本集已播完",PlayerMenus.ending(open,true));
        assertEquals("第 19 集暂缺",PlayerMenus.ending("第 19 集暂缺",false));
    }

    @Test public void controlsDoNotAnnounceCompletionWhileStillPlaying(){
        assertEquals("",PlayerMenus.barrier(18,0,18,false,false,false,false));
        assertEquals("本季已播完",PlayerMenus.barrier(18,0,18,false,false,false,true));
        assertEquals("",PlayerMenus.barrier(0,0,18,false,false,false,false));
        assertEquals("已播完",PlayerMenus.barrier(0,0,18,false,false,false,true));
    }

    @Test public void progressAndOriginalPixelLabelsRequireEvidence(){
        assertEquals(0,PlayerMenus.partial(31000,0),0);
        assertEquals(0,PlayerMenus.partial(95000,100000),0);
        assertEquals(.32,PlayerMenus.partial(32000,100000),.001);
        assertEquals("原画",PlayerMenus.sourceLabel("原画",0));
        assertEquals("原画 · 720P",PlayerMenus.sourceLabel("原画",720));
        assertEquals("480P",PlayerMenus.sourceLabel("480P",720));
    }
}
