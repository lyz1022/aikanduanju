package cn.aikanduanju.tv;

import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import static cn.aikanduanju.tv.Library.*;

// Presentation only. Choosing a different poster never transfers season
// identity, playback, watch progress or permissions between two cards.
final class RecommendationSlots {
    private static final Pattern NUMBERED=Pattern.compile(
        "^(.+?)[\\s　:：·-]*第[\\s　]*([1-9][0-9]{0,7}|[一二三四五六七八九十百千万两][零〇一二三四五六七八九十百千万两]{0,7})[\\s　]*季(?:[：:·].+)?$");
    private final Set<String> occupied=new HashSet<>();
    private final Map<String,String> groups=new HashMap<>();
    private final Map<String,List<Caption>> captions=new HashMap<>();

    // Older catalogues sometimes supply different explicitly numbered titles
    // without a season table. Space these cards apart, but never construct a
    // collection or infer a first season from text. Preserve ordinary homonyms.
    private static final class Caption {
        final String base,ordinal,series;
        final boolean numbered;
        Caption(Show show){
            Season s=show.latest();
            String title=show.title.trim();
            Matcher m=NUMBERED.matcher(title);
            numbered=m.matches();
            base=s.source+"\n"+(numbered?m.group(1).trim():title);
            ordinal=numbered?m.group(2):s.seasonKnown?String.valueOf(s.number):"";
            series=s.seriesKey;
        }
        boolean otherSeason(Caption prior){
            if(!series.isEmpty()&&!prior.series.isEmpty()&&!series.equals(prior.series))return false;
            if(numbered!=prior.numbered)return true;
            return !ordinal.isEmpty()&&!prior.ordinal.isEmpty()&&!ordinal.equals(prior.ordinal);
        }
    }
    void index(Show group){
        if(group.seasons.size()<2||LocalCatalog.mature(group))return;
        for(Season s:group.seasons)groups.put(s.key(),group.key);
    }
    private Set<String> keys(Show show){
        Set<String> ids=new HashSet<>();
        ids.add(show.key);
        for(List<Season> parts:Arrays.asList(show.seasons,show.choices)){
            for(Season s:parts){
                ids.add(s.key());
                if(!s.seriesKey.isEmpty())ids.add(s.source+"\nseries\n"+s.seriesKey);
                String group=groups.get(s.key());
                if(group!=null)ids.add(group);
            }
        }
        return ids;
    }
    boolean contains(Show show){
        if(!Collections.disjoint(occupied,keys(show)))return true;
        if(show.seasons.isEmpty())return false;
        Caption entry=new Caption(show);
        List<Caption> prior=captions.get(entry.base);
        if(prior!=null)for(Caption card:prior)if(entry.otherSeason(card))return true;
        return false;
    }
    void reserve(Show show){
        occupied.addAll(keys(show));
        if(show.seasons.isEmpty())return;
        Caption entry=new Caption(show);
        List<Caption> prior=captions.get(entry.base);
        if(prior==null){prior=new ArrayList<>();captions.put(entry.base,prior);}
        prior.add(entry);
    }
}
