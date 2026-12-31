package cn.aikanduanju.tv;

import static android.view.KeyEvent.*;

/** Login can finish between the down and up events of a repeated key.
 * Back and volume still go to the normal dispatcher. */
final class LoginKeys {
    static final long QUIET_MS=400;
    private boolean waiting;
    private long nextDown;
    private int digitKey=KEYCODE_UNKNOWN;

    void begin(long now){
        waiting=true;
        nextDown=now+QUIET_MS;
        clearDigit();
    }
    void leave(){waiting=false;}
    void clearDigit(){digitKey=KEYCODE_UNKNOWN;}
    boolean hasDigit(){return digitKey!=KEYCODE_UNKNOWN;}

    boolean consume(int key,int action,int repeat,long time){
        if(!waiting&&nextDown==0)return false;
        boolean fresh=action==ACTION_DOWN&&repeat==0;
        if(key>=KEYCODE_DPAD_UP&&key<=KEYCODE_DPAD_RIGHT){
            // An explicit move on the new page permits a new click immediately,
            // but cannot turn a held key's release into an action.
            if(!waiting&&fresh){nextDown=-1;clearDigit();}
            return false;
        }
        boolean digit=key>=KEYCODE_0&&key<=KEYCODE_9||key>=KEYCODE_NUMPAD_0&&key<=KEYCODE_NUMPAD_9;
        if(!digit&&key!=KEYCODE_DPAD_CENTER&&key!=KEYCODE_ENTER&&key!=KEYCODE_NUMPAD_ENTER
                &&key!=KEYCODE_SPACE&&key!=KEYCODE_BUTTON_A)return false;
        // A different physical digit after a failed login is already a new PIN.
        if(!waiting&&fresh&&(time>=nextDown||digit&&key!=digitKey)){
            nextDown=0;
            clearDigit();
            return false;
        }
        if(digit)digitKey=key;
        nextDown=Math.max(nextDown,time+QUIET_MS);
        return true;
    }
}
