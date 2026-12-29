package cn.aikanduanju.tv;

import java.util.*;
import static cn.aikanduanju.tv.Library.*;

// Titles, artwork and the row position are not evidence of a series relationship.
final class SeriesPolicy {
    private static final class Group {
        final Map<String,Season> byId=new LinkedHashMap<>();
        final Map<Integer,String> numbers=new HashMap<>();
        final List<Show> originals=new ArrayList<>();
        boolean conflict;
        void add(Season season,boolean card){
            if(!season.seasonKnown||season.mature||season.id.isEmpty())return;
            String prior=numbers.put(season.number,season.id);
            Season previous=byId.get(season.id);
            if(prior!=null&&!prior.equals(season.id)||previous!=null&&!previous.sameSeason(season))conflict=true;
            if(previous==null||card)byId.put(season.id,season);
        }
    }
    private static String group(Season s){
        if(!s.seriesKey.isEmpty())return s.source+"\nseries:"+s.seriesKey;
        if(!s.groupId.isEmpty())return s.source+"\nlocal:"+s.groupId;
        return "";
    }
    static List<Show> select(List<Show> input,WatchShelf watches){
        Map<String,Group> groups=new LinkedHashMap<>();
        for(Show row:input){
            if(row.seasons.isEmpty())continue;
            Season card=row.latest();
            if(card.mature)continue;
            String identity=group(card);
            if(identity.isEmpty()&&!card.related.isEmpty()){
                // An explicit season table can identify a series even on sites without a group key.
                List<String> members=new ArrayList<>();
                for(Season s:card.related)if(s.source.equals(card.source))members.add(s.key());
                if(members.contains(card.key())){Collections.sort(members);identity=card.source+"\ntable:"+members;}
            }
            if(identity.isEmpty())identity=card.source+"\ncard:"+card.id;
            Group set=groups.get(identity);
            if(set==null){set=new Group();groups.put(identity,set);}
            set.originals.add(row);
            set.add(card,true);
            for(Season s:card.related)if(s.source.equals(card.source))set.add(s,false);
        }
        List<Show> result=new ArrayList<>();
        for(Group group:groups.values()){
            Show original=group.originals.get(0);
            if(group.conflict||group.byId.isEmpty()||group.byId.size()==1&&original.latest().related.isEmpty()
                    &&original.latest().seriesKey.isEmpty()){
                result.addAll(group.originals);continue;
            }
            List<Season> choices=new ArrayList<>(group.byId.values());
            Collections.sort(choices,(l,r)->Integer.compare(l.number,r.number));
            Season active=null,finished=null;
            for(Season s:choices){
                watches.project(Show.online(s));
                if(s.resumable()&&(active==null||active.lastPlayed<s.lastPlayed))active=s;
                if(s.completed()&&(finished==null||finished.lastPlayed<s.lastPlayed))finished=s;
            }
            Season target=active!=null?active:finished!=null?finished:choices.get(0);
            Season copy=watches.local.get(target.key());
            if(target.online&&target.sameSeason(copy)){
                if(target.poster.isEmpty())target.poster=copy.poster;
                if(target.wide.isEmpty())target.wide=copy.wide;
                if(target.description.isEmpty())target.description=copy.description;
            }
            // Before a related season has its own art, reuse the provider's series
            // recommendation image only for display. The playback target stays unchanged.
            if(target.poster.isEmpty())target.seriesArt=original.latest().poster;
            Show selected=Show.online(target);
            selected.choices=Collections.unmodifiableList(choices);
            selected.chooseSeason=active==null&&(finished!=null||target.number!=1);
            result.add(selected);
        }
        return result;
    }
    static int verifiedNext(Show show,Detail detail){
        if(show.choices.isEmpty()||detail==null||!show.latest().completed())return 0;
        int index=detail.continuation(show.latest());
        return index<0?0:detail.episodes.get(index).number;
    }
    static String action(Show show){
        if(show.choices.isEmpty())return "";
        Season s=show.latest();
        if(show.chooseSeason){
            if(s.completed())return "查看全剧";
            return "查看可看季 · 最早第 "+s.number+" 季";
        }
        if(s.resumable())return "继续第 "+s.number+" 季"+(s.resumeNumber>0?"第 "+s.resumeNumber+" 集":"");
        return s.number==1?"从第 1 季看":"查看可看季";
    }
}
