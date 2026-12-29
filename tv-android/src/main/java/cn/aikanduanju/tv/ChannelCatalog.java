package cn.aikanduanju.tv;

import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import static cn.aikanduanju.tv.Library.*;

// A local show can have a group key and several platform season IDs. Reserve all of those IDs.
final class ChannelCatalog {
    // Some recommendation feeds include the season only as the literal
    // suffix of a title. Quote it on the artwork, never use it for identity,
    // ordering, playback or cross-season navigation.
    private static final Pattern SEASON_END=Pattern.compile(
        "第(?:[1-9][0-9]{0,7}|[一二三四五六七八九十百千万两][零〇一二三四五六七八九十百千万两]{0,7})季\\z");
    static String badge(Season season){
        if(season.seasonKnown)return "第"+season.number+"季";
        if(!season.online)return "";
        Matcher suffix=SEASON_END.matcher(season.title.trim());
        return suffix.find()&&suffix.start()>0?suffix.group():"";
    }
    private final Set<String> seen=new HashSet<>();
    private final RecommendationSlots slots=new RecommendationSlots();
    private final HiddenHistory hidden;
    private ChannelCatalog(HiddenHistory hidden){this.hidden=hidden;}
    ChannelCatalog(){this(null);}
    final LinkedHashMap<String,List<Show>> rows=new LinkedHashMap<>();

    static boolean landscape(Season season){
        return !season.wide.isEmpty()&&!season.wide.equals(season.poster);
    }

    static String episodeLabel(Season season){
        if(season.resumeNumber>0)return "第"+season.resumeNumber+"集";
        return "merged".equals(season.resumeId)?"长视频":"";
    }
    static String watchTime(long ms){
        return String.format(Locale.ROOT,"%02d:%02d",ms/60000,ms/1000%60);
    }
    static String cardProgress(Season season){
        String episode=episodeLabel(season);
        return (episode.isEmpty()?"":episode+" · ")+(season.completed()?"已看完":watchTime(season.resumeMs));
    }

    // Tied timestamps identify the day but cannot tell us how many episodes were added.
    static String updateLabel(Show show,Season s){
        if(!show.eventLabel.isEmpty())return show.eventLabel;
        String text=s.ready>0?"现有 "+s.ready+" 集":"";
        if(s.seasonKnown&&(show.seasons.size()>1||s.number>1))text="第 "+s.number+" 季"+(text.isEmpty()?"":" · "+text);
        return text;
    }

    private boolean add(String row,Show show){
        if(show.seasons.isEmpty()||seen.contains(show.key))return false;
        Season s=show.latest();
        if(s.mature||seen.contains(s.key())||hidden!=null&&hidden.hidden(s))return false;
        seen.add(show.key);seen.add(s.key());
        slots.reserve(show);
        if(!rows.containsKey(row))rows.put(row,new ArrayList<>());
        rows.get(row).add(show);
        return true;
    }

    static final String TRACKED="你追的剧更新了",NEW="最近入库",HOT="正在热播",FAVORITES="我的收藏",
        RECOMMEND="推荐",LIKES="你可能喜欢",OTHER="换个口味",CONTINUE="接着看";
    static ChannelCatalog build(List<Show> local,List<Show> history,List<Show> recommendations){
        return build(local,history,recommendations,null);
    }
    static ChannelCatalog build(List<Show> local,List<Show> history,List<Show> recommendations,Show next){
        return build(local,history,recommendations,next,new TvUpdates(),Collections.emptyList(),Collections.emptyList());
    }
    private int size(String key){List<Show> row=rows.get(key);return row==null?0:row.size();}
    private void fill(String key,List<Show> pool,int limit){
        boolean discovery=RECOMMEND.equals(key)||HOT.equals(key)||LIKES.equals(key)||OTHER.equals(key);
        for(Show show:pool){
            if(discovery&&slots.contains(show))continue;
            if(add(key,show)&&size(key)>=limit)break;
        }
    }
    private static long added(Show show){
        long earliest=0;
        for(Season s:show.seasons)if(s.addedAt>0&&(earliest==0||s.addedAt<earliest))earliest=s.addedAt;
        return earliest;
    }
    private static int score(Show show,Set<String> tags){
        int n=0;
        for(String t:show.latest().tags)if(tags.contains(t))n++;
        return n;
    }
    private void likes(Set<String> liked,List<Show> local,List<Show> discover,List<Show> hot,
            List<Show> history,List<Show> favorites){
        if(liked.isEmpty())return;
        for(List<Show> pool:Arrays.asList(history,favorites))
            for(Show item:pool)if(!LocalCatalog.mature(item))slots.reserve(item);
        List<Show> similar=new ArrayList<>();
        for(List<Show> pool:Arrays.asList(discover,local,hot)){
            for(Show item:pool){
                Season s=item.latest();
                if(LocalCatalog.mature(item)||s.validPosition()||score(item,liked)==0)continue;
                similar.add(item);
            }
        }
        Collections.sort(similar,(a,b)->Integer.compare(score(b,liked),score(a,liked)));
        fill(LIKES,similar,7);
    }
    static ChannelCatalog build(List<Show> local,List<Show> history,List<Show> recommendations,Show next,
            TvUpdates updates,List<Show> hot,List<Show> favorites){
        return build(local,history,recommendations,next,updates,hot,favorites,null);
    }
    static ChannelCatalog build(List<Show> local,List<Show> history,List<Show> recommendations,Show next,
            TvUpdates updates,List<Show> hot,List<Show> favorites,HiddenHistory hidden){
        ChannelCatalog feed=new ChannelCatalog(hidden);
        for(Show item:local)feed.slots.index(item);
        Set<String> liked=new LinkedHashSet<>();
        Map<String,Season> interests=new HashMap<>();
        for(Show item:history){
            Season season=item.latest();
            if(season.mature)continue;
            if(season.resumable())feed.add(CONTINUE,item);
            if(season.validPosition())interests.put(season.key(),season);
        }
        for(Show f:favorites)if(!f.latest().mature)interests.put(f.latest().key(),f.latest());
        // Favorite and history rows may carry just an identity. Use this member's
        // already authorized, matching season metadata without per-card requests.
        for(List<Show> pool:Arrays.asList(history,favorites,local,recommendations,hot)){
            for(Show show:pool)for(Season s:show.seasons){
                if(s.mature||s.tags.isEmpty())continue;
                if(s.sameSeason(interests.get(s.key())))liked.addAll(s.tags);
            }
        }
        for(Show change:updates.personal)feed.add(TRACKED,change);
        if(next!=null&&!feed.rows.containsKey(CONTINUE))feed.add(CONTINUE,next);
        // A grouped continuation already represents the other seasons for discovery.
        // Keep individual season identities available to the change and collection rows.
        Set<String> represented=new HashSet<>();
        for(Show item:history)if(item.latest().resumable())for(Season s:item.seasons)represented.add(s.key());
        List<Show> discover=new ArrayList<>();
        for(Show item:recommendations)if(!represented.contains(item.latest().key()))discover.add(item);
        feed.fill(RECOMMEND,discover,7);
        List<Show> entries=new ArrayList<>(),fallback=new ArrayList<>();
        for(Show show:local){
            if(show.latest().mature)continue;
            if(added(show)>0)entries.add(show);
            else fallback.add(show);
        }
        Collections.sort(entries,(l,r)->Long.compare(added(r),added(l)));
        if(!entries.isEmpty())feed.fill(NEW,entries,7);
        else if(!fallback.isEmpty())feed.fill("本地片库",fallback,7);
        feed.fill(HOT,hot,7);
        feed.likes(liked,local,discover,hot,history,favorites);
        feed.fill(FAVORITES,favorites,7);
        Set<String> displayed=new HashSet<>();
        for(List<Show> line:feed.rows.values())for(Show s:line)displayed.addAll(s.latest().tags);
        if(!displayed.isEmpty()){
            List<Show> other=new ArrayList<>();
            for(Show item:discover){
                if(!item.latest().tags.isEmpty()&&score(item,displayed)==0)other.add(item);
            }
            feed.fill(OTHER,other,7);
        }
        return feed;
    }
}
