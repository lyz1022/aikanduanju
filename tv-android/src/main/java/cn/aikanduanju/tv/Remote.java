package cn.aikanduanju.tv;

import java.util.HashMap;
import java.util.Map;

final class Remote {
    static int move(int start, int delta, int count) {
        return count < 1 ? -1 : Math.max(0, Math.min(count - 1, start + delta));
    }

    static int page(int index, int delta, int count, int width) {
        if (index < 0 || count == 0) return -1;
        int current = index / width;
        int page = move(current, delta, 1 + (count - 1) / width);
        return Math.min(count - 1, page * width + index % width);
    }

    // Remember the last focused slot per menu page, including a short final page.
    static final class PageMemory {
        private final Map<Integer,Integer> marks=new HashMap<>();
        int move(int index,int d,int count,int batch){
            int next=Remote.page(index,d,count,batch);
            if(next<0||next==index)return next;
            marks.put(index/batch,index);
            Integer saved=marks.get(next/batch);
            return saved!=null&&saved<count?saved:next;
        }
    }

    static final class Clock {
        private long runningSince = -1, watched;
        void running(boolean running, long now) {
            if (running && runningSince < 0) runningSince = now;
            if (!running && runningSince >= 0) {
                watched = elapsed(now);
                runningSince = -1;
            }
        }
        long elapsed(long now) { return watched + (runningSince < 0 ? 0 : Math.max(0, now - runningSince)); }
        boolean reportable(long now) { return elapsed(now) > 10000; }
    }
}
