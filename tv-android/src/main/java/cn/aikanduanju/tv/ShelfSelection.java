package cn.aikanduanju.tv;

import java.util.*;
import static cn.aikanduanju.tv.Library.Show;

final class ShelfSelection {
    // Only the Continue list commits while held. Once progress is visible,
    // an early release must not launch playback.
    static final class Removal {
        static final int CANCEL=0,PLAY=1,HIDE=2;
        static final long START=300,FULL=1200;
        private int key=-1;
        private long since;
        private boolean visible;
        void start(int code,long now){key=code;since=now;visible=false;}
        boolean active(){return key!=-1;}
        void cancel(){key=-1;}
        boolean due(long now){return active()&&now-since>=FULL;}
        float fraction(long now){
            if(active()&&now-since>=START)visible=true;
            return active()?Math.max(0f,Math.min(1f,(now-since-START)/(float)(FULL-START))):0f;
        }
        int release(int code,long now){
            // Some input devices stamp UP with the original DOWN time.
            // A visible progress bar always rules out a short click.
            int result=key!=code?CANCEL:due(now)?HIDE:!visible&&now>=since&&now-since<START?PLAY:CANCEL;
            cancel();return result;
        }
    }
    // Remember keys only. Returning to a shelf must use the current authorized
    // objects, never a saved object that may no longer be visible.
    static final class Order {
        private final Map<String,Integer> positions=new HashMap<>();
        void save(List<Show> rows){
            positions.clear();
            for(int i=0;i<rows.size();i++)if(rows.get(i)!=null)positions.put(rows.get(i).key,i);
        }
        private int rank(Show show){
            Integer i=positions.get(show.key);
            return i==null?Integer.MAX_VALUE:i;
        }
        void restore(List<Show> rows){
            if(!positions.isEmpty())Collections.sort(rows,(a,b)->Integer.compare(rank(a),rank(b)));
        }
        void clear(){positions.clear();}
    }
    // Commit on release. A long press must never send an orphaned OK release
    // to the page or player that this very gesture opens.
    static final class Press {
        static final int NONE=0,SHORT=1,LONG=2;
        private int key=-1;
        private long since;
        private boolean alternate,held;
        boolean holding(){return key!=-1;}
        void cancel(){key=-1;}
        void down(int code,long time,boolean allowLong){
            key=code;since=time;alternate=allowLong;held=false;
        }
        void repeat(int code){if(code==key)held=true;}
        int up(int code,long time){
            if(code!=key)return NONE;
            cancel();
            return alternate&&(held||time-since>=600)?LONG:SHORT;
        }
    }
}
