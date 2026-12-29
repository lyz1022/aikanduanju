package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;

public class PlayerSeekTest {
    @Test public void preparingTheImageDoesNotChangeTapOrHoldTiming(){
        for(int direction:new int[]{-1,1}){
            PlayerSeek seek=new PlayerSeek();
            assertTrue(seek.start(30000,60000,direction,1000,true));
            assertTrue(seek.prepareDelay(1000)>0);
            assertTrue(seek.prepareDelay(1000)<seek.holdDelay(1000));
            assertEquals(0,seek.prepareDelay(1200));
            assertEquals(100,seek.holdDelay(1200));
            assertEquals(1,seek.holdDelay(1299));
            assertEquals(30000+direction*15000,seek.release(1299));
            assertTrue(seek.start(30000,60000,direction,2000,false));
            assertEquals(0,seek.holdDelay(2300));
            assertEquals(0,seek.prepareDelay(2310));
            assertEquals(30000,seek.preview(2300));
            assertEquals(30000+direction*600,seek.release(2500));
        }
    }
    @Test public void cancelledPreparationCannotBecomeTheNextGesture(){
        PlayerSeek seek=new PlayerSeek();
        assertTrue(seek.start(7000,30000,1,1200,true));
        assertEquals(0,seek.prepareDelay(1430));
        seek.cancel();
        assertFalse(seek.pending());
        assertEquals(-1,seek.release(1550));
        assertTrue(seek.start(20000,45000,-1,1560,false));
        assertEquals(PlayerSeek.PREPARE_MS,seek.prepareDelay(1560));
        assertEquals(300,seek.holdDelay(1560));
        assertEquals(20000,seek.preview(1860));
        assertFalse(seek.resume);
    }

    @Test public void tapOccursOnReleaseOnlyAndTheThresholdStartsFromTheOrigin() {
        PlayerSeek seek=new PlayerSeek();
        assertTrue(seek.start(30000,60000,1,1000,true));
        assertEquals(30000,seek.preview(1299));
        assertEquals(45000,seek.release(1299));
        assertEquals(-1,seek.release(1299));
        assertFalse(seek.pending());
        seek.start(30000,60000,1,3000,true);
        assertEquals(30000,seek.release(3300));
        seek.start(30000,60000,-1,5000,false);
        assertEquals(15000,seek.release(5000));
        assertFalse(seek.resume);
    }
    @Test public void elapsedTimeControlsThePointerIndependentOfInputRepeatsAndPlaybackSpeed(){
        long[] lengths={30000,60000,120000,300000},perSecond={1500,3000,6000,8000};
        PlayerSeek seek=new PlayerSeek();
        for(int i=0;i<lengths.length;i++)for(int sign:new int[]{-1,1})
            for(int interval:new int[]{0,200,50})for(int seconds:new int[]{1,3,5}){
                long mid=lengths[i]/2,down=10000,up=down+300+1000L*seconds;
                assertTrue(seek.start(mid,lengths[i],sign,down,true));
                if(interval>0)for(long t=down+interval;t<up;t+=interval)
                    assertFalse(seek.start(mid,lengths[i],sign,t,false));
                assertEquals(mid,seek.preview(down+300));
                assertEquals(mid+sign*perSecond[i]/2,seek.preview(down+800));
                assertEquals(mid+sign*perSecond[i]*seconds,seek.release(up));
                assertTrue(seek.resume);
            }
    }
    @Test public void progressIsContinuousAndAnOldTimestampCannotTurnADragIntoATap(){
        PlayerSeek seek=new PlayerSeek();
        seek.start(30000,60000,1,0,true);
        for(int ms=0;ms<=1000;ms+=10)assertEquals(30000+ms*3,seek.preview(300+ms));
        assertEquals(33000,seek.release(0));
        seek.start(30000,60000,-1,2000,false);
        assertEquals(27000,seek.release(3300));
        assertFalse(seek.resume);
    }
    @Test public void boundsAndCancelledGesturesNeverChangeEpisodes(){
        PlayerSeek seek=new PlayerSeek();
        for(long duration:new long[]{-1,0,100})assertFalse(seek.start(0,duration,1,100,true));
        assertTrue(seek.start(28555,30000,1,100,true));
        assertEquals(29900,seek.preview(3000));
        assertEquals(29900,seek.release(4000));
        assertTrue(seek.start(1000,30000,-1,5000,false));
        assertEquals(0,seek.preview(6000));
        seek.cancel();
        assertEquals(-1,seek.preview(6100));
        assertEquals(-1,seek.release(6100));
        assertTrue(seek.start(1000,30000,-1,6500,false));
        assertEquals(0,seek.release(8000));
    }

    @Test public void threeColumnsAndTailPageHaveNoEmptyFocus() {
        assertEquals(30,PlayerSeek.move(29,1000,1,true,false,3,30));
        assertEquals(29,PlayerSeek.move(30,1000,-1,true,false,3,30));
        assertEquals(999,PlayerSeek.move(984,1000,1,false,true,3,30));
        assertEquals(999,PlayerSeek.move(999,1000,1,false,false,3,30));
        assertEquals(999,PlayerSeek.move(999,1000,1,true,false,3,30));
        assertEquals(969,PlayerSeek.move(999,1000,-1,false,true,3,30));
    }

    @Test public void pictureFocusStaysWithinEachRow() {
        assertEquals(1,PlayerSeek.picture(1,1,true,12));
        assertEquals(3,PlayerSeek.picture(1,1,false,12));
        assertEquals(5,PlayerSeek.picture(3,1,false,12));
        assertEquals(9,PlayerSeek.picture(6,1,false,12));
        assertEquals(11,PlayerSeek.picture(9,1,false,12));
        assertEquals(11,PlayerSeek.picture(11,1,false,12));
        assertEquals(10,PlayerSeek.picture(11,-1,true,12));
    }

    @Test public void pictureOnlyFocusesApplicableDefaultActions(){
        for(int zoom=7;zoom<=9;zoom++){
            assertEquals(zoom,PlayerSeek.picture(zoom,1,false,10));
            assertEquals(10,PlayerSeek.picture(zoom,1,false,11));
        }
        assertEquals(10,PlayerSeek.picture(10,1,true,11));
        assertEquals(7,PlayerSeek.picture(10,-1,false,11));
        assertEquals(8,PlayerSeek.picture(11,-1,false,12));
    }

    @Test public void backPressCancelsBeforeDirectionKeyIsReleased(){
        PlayerSeek seek=new PlayerSeek();
        assertTrue(seek.start(30000,120000,-1,0,true));
        assertEquals(30000,seek.origin);
        assertTrue(seek.back(true,false));
        seek.cancel();
        assertTrue(seek.back(true,true));
        assertEquals(-1,seek.release(650));
        assertTrue(seek.back(false,false));
        assertFalse(seek.back(true,false));
        assertFalse(seek.back(false,false));
    }

}
