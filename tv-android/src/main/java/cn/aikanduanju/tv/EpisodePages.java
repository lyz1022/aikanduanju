package cn.aikanduanju.tv;

import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

// A remote types a one-based page number. A page index is never an episode ID.
final class EpisodePages {
    static final int RANGE_COLUMNS=2, RANGE_BATCH=16;
    // The small season selector has one line for the count. Full information
    // including missing episodes stays in the drawer heading and spoken label.
    static String seasonTile(String count){
        int separator=count.indexOf(" · ");
        return (separator<0?count:count.substring(0,separator)).replace(" ","");
    }
    static String summary(Library.Season season){
        int total=season.knownTotal();
        if(!season.waiting&&total>0&&(season.online||season.completeLocal||season.catalogTotal>0))return "共 "+total+" 集";
        return season.ready>0?"现有 "+season.ready+" 集":"查看分集";
    }
    private static boolean ordered(Library.Season season,Library.Detail data){
        return !data.partial&&!season.waiting&&!data.orderPending&&data.ambiguous.isEmpty();
    }
    // Only the span between two playable numbers proves a gap. The first number can
    // continue a previous season, and the declared total can include an unreleased tail.
    static String count(Library.Season season,Library.Detail data){
        int n=data.numbered;
        if(n==0)return data.episodes.isEmpty()?"":"长视频";
        int span=data.episodes.get(n-1).number-data.episodes.get(0).number+1;
        boolean known=ordered(season,data);
        String label=known&&season.knownTotal()==span?"共 "+span+" 集":"现有 "+n+" 集";
        if(known&&span>n)label+=" · 缺 "+(span-n)+" 集";
        return data.episodes.size()>n?label+" · 长视频":label;
    }
    static String scope(Library.Season season){
        return season.online+"\n"+season.key()+"\n"+season.number;
    }

    // Real indices always refer to the authorized catalogue. Only the view uses
    // slots, so a missing number can never acquire a file, ID or playback mark.
    static final class Grid {
        private final Library.Detail data;
        private final String key;
        private final int batch;
        private final int[] slots;
        private final int firstGap;

        Grid(Library.Season season,Library.Detail data,int pageSize){
            if(pageSize<1)throw new IllegalArgumentException("pageSize");
            this.data=data;
            key=scope(season)+"\n"+pageSize;
            batch=pageSize;
            slots=new int[data.episodes.size()];
            boolean ordered=ordered(season,data);
            int gap=0,extra=0;
            for(int i=1;i<slots.length;i++){
                if(ordered&&i<data.numbered){
                    int previous=data.episodes.get(i-1).number;
                    int missing=data.episodes.get(i).number-previous-1;
                    if(previous>0&&missing>0){
                        if(gap==0)gap=previous+1;
                        // A full disabled page would strand focus. Collapse such
                        // a run into one range, never allocate up to a remote ID.
                        int add=missing<batch?missing:batch>1?1:0;
                        if(add<=Integer.MAX_VALUE-slots.length-extra)extra+=add;
                    }
                }
                slots[i]=i+extra;
            }
            firstGap=gap;
        }
        int size(){return slots.length==0?0:slots[slots.length-1]+1;}
        int pages(){return slots.length==0?0:1+(size()-1)/batch;}
        int slot(int real){return real<0||real>=slots.length?-1:slots[real];}
        int index(int slot){
            int real=Arrays.binarySearch(slots,slot);
            return real>=0?real:-1;
        }
        int page(int real){return slot(real)<0?-1:slots[real]/batch;}
        int first(int page){return page*batch;}
        int last(int page){return first(page)+Math.min(batch,size()-first(page))-1;}
        int firstIndex(int page){
            int i=Arrays.binarySearch(slots,first(page));
            return i>=0?i:-i-1;
        }
        int playable(int page){
            int end=page+1<pages()?firstIndex(page+1):slots.length;
            return end-firstIndex(page);
        }
        int number(int slot){
            int real=Arrays.binarySearch(slots,slot);
            if(real>=0)return data.episodes.get(real).number;
            int prev=-real-2;
            return data.episodes.get(prev).number+(slot-slots[prev]);
        }
        private int endNumber(int slot){
            int next=index(slot+1);
            return next>0&&index(slot)<0?data.episodes.get(next).number-1:number(slot);
        }
        private String numbers(int slot){
            int start=number(slot),end=endNumber(slot);
            return start==end?String.valueOf(start):start+"–"+end;
        }
        String name(int slot){return number(slot)==0?"长视频":"第 "+numbers(slot)+" 集";}
        String missing(int slot){
            String label=numbers(slot);
            return label.length()>8&&number(slot)!=endNumber(slot)?"多集暂缺":label+" 暂缺";
        }
        String caption(int page){
            int a=first(page),b=last(page);
            if(number(a)==0)return "长视频";
            if(endNumber(b)==0)return number(a)+"–长视频";
            return a==b?numbers(a):number(a)+"–"+endNumber(b);
        }
        String range(int page){
            if(number(first(page))==0)return "长视频";
            if(endNumber(last(page))==0)return number(first(page))+" 至长视频";
            return caption(page)+" 集";
        }
        int gap(int real){
            if(firstGap==0||real<0||real>=data.numbered)return 0;
            int page=page(real),slot=slot(real);
            int start=first(page),end=last(page);
            if(slot>start&&index(slot-1)<0)return data.episodes.get(real-1).number+1;
            if(slot<end&&index(slot+1)<0)return number(slot+1);
            for(int i=start;i<=end;i++)if(index(i)<0)return number(i);
            return 0;
        }
        boolean top(int real,int columns){
            int page=page(real);
            return (slot(real)-first(page))/columns==(slot(firstIndex(page))-first(page))/columns;
        }
        private int nearest(int start,int end,int target){
            target=Math.min(end,target);
            int pos=Arrays.binarySearch(slots,target);
            if(pos>=0)return pos;
            int right=-pos-1,left=right-1;
            if(right<slots.length&&slots[right]<=end&&
                (left<0||slots[left]<start||slots[right]-target<=target-slots[left]))return right;
            return left>=0&&slots[left]>=start?left:-1;
        }
        private int vertical(int real,int d,int columns){
            int slot=slot(real),column=(slot%batch)%columns;
            if(d<0&&top(real,columns))return real;
            for(int row=slot-column+d*columns;row>=0&&row<size();row+=d*columns){
                int n=nearest(row,Math.min(row+columns-1,size()-1),row+column);
                if(n>=0)return n;
            }
            return real;
        }
    }

    // Each visit remembers real episode IDs, never a potentially stale slot.
    // A range jump to a new page starts at its first playable episode. Page
    // keys keep the offset for unvisited pages, clamping only the destination.
    static final class Memory {
        private final Map<String,Map<Integer,String>> pages=new HashMap<>();

        void remember(Grid grid,int real){
            int page=grid.page(real);
            if(page<0)return;
            Map<Integer,String> marks=pages.get(grid.key);
            if(marks==null){marks=new HashMap<>();pages.put(grid.key,marks);}
            marks.put(page,grid.data.episodes.get(real).id);
        }
        int choose(Grid grid,int real,int page){return turn(grid,real,page,0);}
        private int turn(Grid grid,int real,int page,int offset){
            if(page<0||page>=grid.pages()||grid.page(real)<0||page==grid.page(real))return real;
            remember(grid,real);
            String saved=pages.get(grid.key).get(page);
            if(saved!=null){
                int start=grid.firstIndex(page),end=start+grid.playable(page);
                for(int i=start;i<end;i++)if(saved.equals(grid.data.episodes.get(i).id))return i;
            }
            return grid.nearest(grid.first(page),grid.last(page),grid.first(page)+offset);
        }
        int move(Grid grid,int real,int d,boolean horizontal,boolean page,int columns){
            if(grid.page(real)<0||d==0)return real;
            if(page)return turn(grid,real,grid.page(real)+d,grid.slot(real)%grid.batch);
            int next=horizontal?Remote.move(real,d,grid.slots.length):grid.vertical(real,d,columns);
            if(grid.page(next)!=grid.page(real))remember(grid,real);
            return next;
        }
    }

    static String append(String digits,int digit,int count){
        int limit=Math.min(8,Math.max(3,String.valueOf(count).length()+1));
        return digit<0 || digit>9 || digits.length()>=limit ? digits : digits+digit;
    }
    static String erase(String digits){
        return digits.isEmpty()?"":digits.substring(0,digits.length()-1);
    }
    static int page(String digits,int count){
        if(digits.isEmpty()||digits.length()>8)return -1;
        int value=0;
        for(int i=0;i<digits.length();i++){
            int digit=digits.charAt(i)-'0';
            if(digit<0||digit>9)return -1;
            value=value*10+digit;
        }
        return value>=1 && value<=count ? value-1 : -1;
    }
}
