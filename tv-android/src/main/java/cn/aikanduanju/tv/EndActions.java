package cn.aikanduanju.tv;

import java.util.*;
import static cn.aikanduanju.tv.Library.*;

/** An end card is based on this season's verified catalogue, never on its title. */
final class EndActions {
    private EndActions(){}

    static boolean autoplay(boolean enabled,int next,boolean playing,boolean drawer,boolean stopAfter){
        return enabled&&next>=0&&playing&&!drawer&&!stopAfter;
    }

    static boolean seasonEnd(Season season,Detail data,int index){
        if(!data.seasonComplete||data.partial||season.waiting||data.orderPending||
            !data.ambiguous.isEmpty()||data.firstGap>0||index<0||index!=data.numbered-1)return false;
        int last=data.episodes.get(index).number,total=season.knownTotal();
        // A later season may have continuous episode numbers, e.g. episodes 51–80.
        return last>0&&(total<=0||last==total||data.numbered==total);
    }
    static boolean seriesEnd(Season season,Detail data,int index){
        return seasonEnd(season,data,index)&&data.seriesComplete&&data.nextSeasonId.isEmpty();
    }
    static Season nextSeason(Season season,Detail data,int index,List<Season> known){
        if(!seasonEnd(season,data,index)||data.seriesComplete||data.nextSeasonId.isEmpty()
            ||!season.seasonKnown||season.number==Integer.MAX_VALUE||season.id.equals(data.nextSeasonId))return null;
        Season match=null;
        for(Season item:data.related){
            if(!item.source.equals(season.source))continue;
            if(item.id.equals(data.nextSeasonId)){
                if(!item.seasonKnown||item.number!=season.number+1||item.mature!=season.mature||
                    !item.seriesKey.isEmpty()&&!season.seriesKey.isEmpty()&&!item.seriesKey.equals(season.seriesKey))return null;
                match=item;
            }else if(item.seasonKnown&&item.number==season.number+1)return null;
        }
        if(match==null)return null;
        // If an authorized local copy exists, keep its resume marker and stable identity.
        for(Season item:known){
            if(!item.source.equals(season.source))continue;
            if(item.id.equals(match.id)){
                if(!item.sameSeason(match)||item.mature!=match.mature)return null;
                if(item.seasonKnown)match=item;
            }else if(item.seasonKnown&&item.number==season.number+1)return null;
        }
        return match;
    }

    static List<Show> similar(Show current,Season season,List<Show> visible){
        List<Show> matches=new ArrayList<>();
        if(season.mature||season.tags.isEmpty())return matches;
        Set<String> ids=new HashSet<>(),groups=new HashSet<>(),series=new HashSet<>();
        for(Season item:current.seasons)reserve(item,ids,groups,series);
        for(Show show:visible){
            if(show.seasons.isEmpty()||LocalCatalog.mature(show))continue;
            Season target=show.latest();
            if(target.online||target.ready<1||Collections.disjoint(season.tags,target.tags))continue;
            boolean duplicate=false;
            for(Season item:show.seasons){
                if(ids.contains(item.key())||groups.contains(item.source+"\n"+item.groupId)
                    ||series.contains(item.source+"\n"+item.seriesKey)){duplicate=true;break;}
            }
            if(duplicate)continue;
            matches.add(show);
            for(Season item:show.seasons)reserve(item,ids,groups,series);
            if(matches.size()==5)break;
        }
        return matches;
    }
    private static void reserve(Season s,Set<String> ids,Set<String> groups,Set<String> series){
        ids.add(s.key());
        if(!s.groupId.isEmpty())groups.add(s.source+"\n"+s.groupId);
        if(!s.seriesKey.isEmpty())series.add(s.source+"\n"+s.seriesKey);
    }
}
