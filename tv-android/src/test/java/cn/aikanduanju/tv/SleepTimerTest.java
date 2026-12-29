package cn.aikanduanju.tv;

import org.junit.Test;
import static cn.aikanduanju.tv.SleepTimer.Choice.*;
import static org.junit.Assert.*;

public class SleepTimerTest {
    @Test public void timeCountsDuringPauseBufferingAndBackground(){
        for(SleepTimer.Choice choice:new SleepTimer.Choice[]{MINUTES_15,MINUTES_30,MINUTES_60}){
            SleepTimer timer=new SleepTimer();
            long start=2350, duration=choice.minutes*60000L;
            timer.set(choice,start);
            assertEquals(duration,timer.delay(start));
            assertEquals(duration-300000,timer.delay(start+300000));
            assertFalse(timer.due(start+duration-1));
            assertTrue(timer.due(start+duration));
            assertTrue(timer.due(start+duration+60000));
            assertEquals(0,timer.delay(start+duration+60000));
            timer.clear();
            assertFalse(timer.due(start+duration+60000));
            assertEquals("关",timer.summary(start));
        }
    }
    @Test public void lastEpisodeAndMinuteDeadlineBlockBothPreparationAndAutoplay(){
        SleepTimer timer=new SleepTimer();
        timer.set(MINUTES_15,0);
        assertFalse(timer.blocksNext(895000,4999));
        assertTrue(timer.blocksNext(895000,5000));
        assertTrue(timer.naturalEnd(900000));
        assertEquals(OFF,timer.choice());
        timer.set(THIS_EPISODE,901000);
        assertTrue(timer.blocksNext(901000,100000));
        assertTrue(timer.naturalEnd(902000));
        assertFalse(timer.naturalEnd(903000));
    }
    @Test public void onlyNaturalEndsSpendAnEpisodeAndTimeDoesNotReduceTheCount(){
        SleepTimer timer=new SleepTimer();
        timer.set(THREE_EPISODES,120);
        assertFalse(timer.blocksNext(120,600));
        assertEquals("剩 3 集",timer.summary(3000000));
        assertFalse(timer.naturalEnd(3001000));
        assertEquals(TWO_EPISODES,timer.choice());
        assertFalse(timer.naturalEnd(3002000));
        assertEquals(THIS_EPISODE,timer.choice());
        assertTrue(timer.blocksNext(3002001,100));
        assertTrue(timer.naturalEnd(3003000));
        assertFalse(timer.blocksNext(3003001,0));
        assertEquals(OFF,timer.choice());
    }
    @Test public void resetChangeAndNewPlayerCannotInheritAnOldStop(){
        SleepTimer timer=new SleepTimer();
        assertEquals(OFF,timer.choice());
        timer.set(MINUTES_15,500);
        timer.set(MINUTES_30,2500);
        assertFalse(timer.due(900500));
        assertEquals("剩 15 分钟",timer.summary(902500));
        assertEquals("剩 1 秒",timer.summary(1802000));
        timer.set(TWO_EPISODES,1802000);
        assertFalse(timer.due(9000000));
        assertEquals(-1,timer.delay(9000000));
        timer.set(OFF,9000000);
        assertFalse(timer.naturalEnd(9100000));
        timer.set(THIS_EPISODE,9200000);
        assertFalse(new SleepTimer().naturalEnd(9400000));
    }
}
