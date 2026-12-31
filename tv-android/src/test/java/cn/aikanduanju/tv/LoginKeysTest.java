package cn.aikanduanju.tv;

import org.junit.Test;
import static android.view.KeyEvent.*;
import static org.junit.Assert.*;

public class LoginKeysTest {
    private final LoginKeys keys=new LoginKeys();

    @Test public void normalEntryStillAllowsRepeatedDigitsAndClicks(){
        for(int i=0;i<6;i++){
            assertFalse(keys.consume(KEYCODE_5,ACTION_DOWN,0,10*i));
            assertFalse(keys.consume(KEYCODE_5,ACTION_UP,0,10*i+1));
        }
    }
    @Test public void waitingDoesNotExposeASubmitActionEvenAfterALongWait(){
        keys.begin(100);
        for(int key:new int[]{KEYCODE_DPAD_CENTER,KEYCODE_ENTER,KEYCODE_NUMPAD_ENTER,KEYCODE_SPACE,
                KEYCODE_BUTTON_A,KEYCODE_0,KEYCODE_9,KEYCODE_NUMPAD_0,KEYCODE_NUMPAD_9}){
            assertTrue(keys.consume(key,ACTION_DOWN,0,5000));
            assertTrue(keys.consume(key,ACTION_UP,0,5100));
        }
    }
    @Test public void backAndSystemVolumeRemainAvailable(){
        keys.begin(100);
        for(int key:new int[]{KEYCODE_BACK,KEYCODE_ESCAPE,KEYCODE_VOLUME_UP,KEYCODE_VOLUME_DOWN,KEYCODE_VOLUME_MUTE}){
            assertFalse(keys.consume(key,ACTION_DOWN,0,110));
            assertFalse(keys.consume(key,ACTION_UP,0,115));
        }
    }
    @Test public void longHoldAcrossScreenChangeCannotClickOnRelease(){
        keys.begin(100);
        assertTrue(keys.consume(KEYCODE_DPAD_CENTER,ACTION_DOWN,0,250));
        keys.leave();
        assertTrue(keys.consume(KEYCODE_DPAD_CENTER,ACTION_DOWN,1,1200));
        assertTrue(keys.consume(KEYCODE_DPAD_CENTER,ACTION_UP,0,3000));
        assertFalse(keys.consume(KEYCODE_DPAD_CENTER,ACTION_DOWN,0,3400));
        assertFalse(keys.consume(KEYCODE_DPAD_CENTER,ACTION_UP,0,3410));
    }
    @Test public void burstAcrossQuickResponseEndsOnlyAfterQuietPeriod(){
        keys.begin(100);
        keys.leave();
        for(int time=180;time<=1380;time+=120){
            assertTrue(keys.consume(KEYCODE_ENTER,ACTION_DOWN,0,time));
            assertTrue(keys.consume(KEYCODE_ENTER,ACTION_UP,0,time+10));
        }
        assertFalse(keys.consume(KEYCODE_ENTER,ACTION_DOWN,0,1790));
        assertFalse(keys.consume(KEYCODE_ENTER,ACTION_UP,0,1795));
    }
    @Test public void retriesCanStartImmediatelyAfterNavigatingOrAfterASlowResponse(){
        keys.begin(100);keys.leave();
        assertTrue(keys.consume(KEYCODE_1,ACTION_UP,0,130));
        assertFalse(keys.consume(KEYCODE_DPAD_RIGHT,ACTION_DOWN,0,140));
        assertFalse(keys.consume(KEYCODE_DPAD_CENTER,ACTION_DOWN,0,170));
        keys.begin(180);keys.leave();
        assertFalse(keys.consume(KEYCODE_NUMPAD_1,ACTION_DOWN,0,800));
    }
    @Test public void onlyTheRepeatedDigitIsBlockedOnImmediateRetry(){
        keys.begin(100);
        assertTrue(keys.consume(KEYCODE_1,ACTION_UP,0,110));
        keys.leave();
        assertTrue(keys.consume(KEYCODE_1,ACTION_DOWN,0,140));
        assertTrue(keys.consume(KEYCODE_1,ACTION_UP,0,150));
        assertFalse(keys.consume(KEYCODE_2,ACTION_DOWN,0,180));
        assertFalse(keys.hasDigit());
        assertFalse(keys.consume(KEYCODE_2,ACTION_UP,0,190));
        assertFalse(keys.consume(KEYCODE_2,ACTION_DOWN,0,200));
    }
    @Test public void numericRetryAfterOnScreenEntryAndDigitExpiry(){
        keys.begin(100);keys.leave();
        assertFalse(keys.consume(KEYCODE_NUMPAD_8,ACTION_DOWN,0,130));
        keys.begin(160);
        assertTrue(keys.consume(KEYCODE_NUMPAD_8,ACTION_UP,0,170));
        assertTrue(keys.hasDigit());
        keys.clearDigit();
        assertFalse(keys.hasDigit());
        keys.leave();
        assertFalse(keys.consume(KEYCODE_NUMPAD_8,ACTION_DOWN,0,600));
    }
}
