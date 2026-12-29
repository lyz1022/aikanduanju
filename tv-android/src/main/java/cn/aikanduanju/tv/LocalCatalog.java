package cn.aikanduanju.tv;

import java.text.Collator;
import java.util.*;
import static cn.aikanduanju.tv.Library.*;

// All options are derived from the already visible seasons. Unknown fields never imply a tag or a gap.
final class LocalCatalog {
    static final String WATCH="最近观看", DOWNLOAD="最近入库", COUNT="本地集数", SPACE="占用空间", TITLE="按剧名";
    static final String DONE="集数齐全", WAIT="等待更新", GAP="有缺集";
    String kind="", tag="", order=WATCH;
    String[] applied={"","",""};
    final List<String> kinds=new ArrayList<>(), tags=new ArrayList<>(), sources=new ArrayList<>(),
        files=new ArrayList<>(), orders=new ArrayList<>();
    final List<Show> results=new ArrayList<>();
    private final Collator names=Collator.getInstance(Locale.CHINA);

    static int ready(Show show){int n=0;for(Season s:show.seasons)n+=s.ready;return n;}
    static long bytes(Show show){long n=0;for(Season s:show.seasons)n+=s.bytes;return n;}
    static long downloaded(Show show){long at=0;for(Season s:show.seasons)at=Math.max(at,s.downloaded);return at;}
    static String dateLabel(long time,long now){
        Calendar day=Calendar.getInstance(),item=Calendar.getInstance();
        day.setTimeInMillis(now);item.setTimeInMillis(time);
        boolean sameYear=day.get(Calendar.YEAR)==item.get(Calendar.YEAR);
        String[] labels={"今天","昨天","前天"};
        for(String label:labels){
            if(day.get(Calendar.YEAR)==item.get(Calendar.YEAR)&&day.get(Calendar.DAY_OF_YEAR)==item.get(Calendar.DAY_OF_YEAR))
                return label;
            day.add(Calendar.DAY_OF_YEAR,-1);
        }
        return new java.text.SimpleDateFormat(sameYear?"M月d日":"yy-MM-dd",Locale.CHINA).format(new Date(time));
    }
    static boolean mature(Show show){for(Season s:show.seasons)if(s.mature)return true;return false;}
    static boolean file(Show show,String key){
        if(key.isEmpty())return true;
        for(Season s:show.seasons){
            if(GAP.equals(key)&&s.gaps>0||WAIT.equals(key)&&s.waiting)return true;
            if(DONE.equals(key)&&!s.completeLocal)return false;
        }
        return DONE.equals(key);
    }
    private boolean category(Season s){
        return kind.isEmpty()||kind.equals(s.kind)||s.kind.isEmpty()&&s.tags.contains(kind);
    }
    boolean match(Show show,String[] fields){
        if(!fields[0].isEmpty()&&!show.latest().source.equals(fields[0]))return false;
        if(!fields[1].isEmpty()&&"看过".equals(fields[1])!=(show.latest().lastPlayed>0))return false;
        if(!file(show,fields[2]))return false;
        for(Season s:show.seasons)if(category(s)&&(tag.isEmpty()||s.tags.contains(tag)))return true;
        return false;
    }
    void update(List<Show> allowed,boolean reveal){
        List<Show> visible=Library.visibleShows(allowed,reveal);
        sources.clear();kinds.clear();files.clear();orders.clear();results.clear();tags.clear();
        boolean dates=false,space=false;
        for(Show show:visible){
            if(!sources.contains(show.latest().source))sources.add(show.latest().source);
            dates|=downloaded(show)>0;space|=bytes(show)>0;
            for(Season s:show.seasons)for(String k:new String[]{"漫剧","短剧"})
                if(!kinds.contains(k)&&(k.equals(s.kind)||s.kind.isEmpty()&&s.tags.contains(k)))kinds.add(k);
        }
        if(kinds.remove("漫剧"))kinds.add(0,"漫剧");
        if(!kinds.contains(kind))kind="";
        Map<String,Integer> counts=new HashMap<>();
        for(Show show:visible){
            Set<String> once=new HashSet<>();
            for(Season s:show.seasons)if(category(s))once.addAll(s.tags);
            for(String t:once)if(!kinds.contains(t))counts.put(t,counts.containsKey(t)?counts.get(t)+1:1);
        }
        tags.addAll(counts.keySet());
        Collections.sort(tags,(a,b)->{
            int n=Integer.compare(counts.get(b),counts.get(a));
            return n!=0?n:names.compare(a,b);
        });
        for(String name:new String[]{DONE,WAIT,GAP})for(Show show:visible)if(file(show,name)){files.add(name);break;}
        if(!tags.contains(tag))tag="";
        if(sources.size()<2||!sources.contains(applied[0]))applied[0]="";
        if(!files.contains(applied[2]))applied[2]="";
        orders.add(WATCH);if(dates)orders.add(DOWNLOAD);orders.add(COUNT);if(space)orders.add(SPACE);orders.add(TITLE);
        if(!orders.contains(order))order=WATCH;
        for(Show show:visible)if(match(show,applied))results.add(show);
        Collections.sort(results,(a,b)->{
            if(TITLE.equals(order))return names.compare(a.title,b.title);
            if(WATCH.equals(order)&&a.pinnedAt()!=b.pinnedAt())return Long.compare(b.pinnedAt(),a.pinnedAt());
            int diff=WATCH.equals(order)?Long.compare(b.latest().lastPlayed,a.latest().lastPlayed):
                COUNT.equals(order)?Integer.compare(ready(b),ready(a)):SPACE.equals(order)?Long.compare(bytes(b),bytes(a)):0;
            return diff!=0?diff:Long.compare(downloaded(b),downloaded(a));
        });
    }
    void reset(){kind=tag="";Arrays.fill(applied,"");}
}
