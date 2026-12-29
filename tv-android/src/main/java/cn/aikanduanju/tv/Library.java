package cn.aikanduanju.tv;

import java.util.*;
import java.util.regex.Pattern;
import org.json.*;

// Stable identities are always source + series + episode ID. Never infer a missing ID from a row number.
final class Library {
    private static final Pattern LOCAL = Pattern.compile(
        "/api/(?:downloads/[a-zA-Z0-9_-]+/(?:file|episodes/[0-9]+)|offline/external/[a-f0-9]{32})");
    private static final Pattern POSTER = Pattern.compile(
        "/api/offline/poster/[a-zA-Z0-9_-]+(?:\\?v=[0-9]+)?");

    static boolean isFile(String path){return LOCAL.matcher(path).matches();}
    private static long millis(double seconds){
        return seconds>0 && seconds<Long.MAX_VALUE/1000.0 ? Math.round(seconds*1000) : 0;
    }
    static boolean visible(JSONObject row) {
        if (row == null || rated(row) || row.optBoolean("hidden")) return false;
        return !row.optString("source").isEmpty() && !row.optString("seriesId").isEmpty();
    }
    static boolean rated(JSONObject row) {
        return row.optBoolean("adult") || row.optInt("adult")==1 || row.optBoolean("isAdult") || row.optInt("isAdult")==1;
    }

    // Project the authorized shelf before calculating titles, history, tags or counts.
    // Keep season identity so progress written by the player reaches the original shelf.
    static List<Show> visibleShows(List<Show> all,boolean reveal) {
        List<Show> visible=new ArrayList<>();
        for (Show show:all) {
            if(show.seasons.isEmpty())continue;
            if(reveal){visible.add(show);continue;}
            Show safe=null;
            for(Season s:show.seasons)if(!s.mature){
                if(safe==null)safe=new Show(show.key,s.seriesName.isEmpty()?s.title:s.seriesName);
                safe.seasons.add(s);
            }
            if(safe!=null)visible.add(safe.seasons.size()==show.seasons.size()?show:safe);
        }
        return visible;
    }

    // The member count and Continue channel use the same projection, even if this
    // session has confirmed an age restriction elsewhere in the app.
    static List<Show> history(List<Show> local,Collection<Show> online) {
        List<Show> items=visibleShows(local,false);
        items.addAll(visibleShows(new ArrayList<>(online),false));
        Set<String> shown=new HashSet<>();
        for(Iterator<Show> it=items.iterator();it.hasNext();){
            Show show=it.next();
            if(show.latest().lastPlayed<=0||!shown.add(show.key))it.remove();
        }
        Collections.sort(items,(l,r)->Long.compare(r.latest().lastPlayed,l.latest().lastPlayed));
        return items;
    }

    static List<Show> group(JSONArray rows) { return group(rows,null); }
    static List<Show> group(JSONArray rows,Directory directory) {
        LinkedHashMap<String, Show> byId = new LinkedHashMap<>();
        Set<String> seen = new HashSet<>();
        if (rows == null) return new ArrayList<>();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            boolean shown=directory==null?visible(row):directory.allowedLocal(row)&&directory.local(row.optString("source"));
            if (!shown || row.optString("seriesId").isEmpty() || row.optInt("ready") < 1 && row.optJSONObject("merged") == null) continue;
            Season s = new Season(row);
            if(directory!=null&&!directory.sync)s.pinnedAt=0;
            if (!seen.add(s.key())) continue;
            String group = s.groupId;
            String key = s.source + "\n" + (group.isEmpty() ? "id:" + s.id : "group:" + group);
            Show show = byId.get(key);
            if (show == null) {
                show = new Show(key, row.optString("seriesName"));
                byId.put(key, show);
            }
            show.seasons.add(s);
        }
        for (Show show : byId.values()) {
            Collections.sort(show.seasons, (a,b) -> Integer.compare(a.number,b.number));
            if (show.title.trim().isEmpty()) show.title = show.seasons.get(0).title;
        }
        return new ArrayList<>(byId.values());
    }

    static final class Show {
        final String key;
        final List<Season> seasons = new ArrayList<>();
        // Only recommendation cards own this list. The actual visit still has one selected season.
        List<Season> choices=Collections.emptyList();
        boolean chooseSeason;
        String eventLabel="",eventDate="",eventEpisode="",eventCover="";
        long eventAt;
        String title;
        Show(String key, String title) { this.key = key; this.title = title; }
        static Show online(Season season) {
            Show card=new Show(season.key(),season.title);
            card.seasons.add(season);
            return card;
        }
        // Related seasons belong to a single visit. Keep the original card and
        // history entry bound to their source + series ID, even after sorting.
        Show forDetail(Season target) {
            if(target.online){
                Show visit=online(target);
                for(Season choice:choices)if(!choice.key().equals(target.key()))visit.seasons.add(choice);
                Collections.sort(visit.seasons,(a,b)->Integer.compare(a.number,b.number));
                return visit;
            }
            Show visit=new Show(key,title);
            visit.seasons.addAll(choices.isEmpty()?seasons:choices);
            return visit;
        }
        String titleFor(Season season) {
            return season.online&&!season.title.isEmpty()?season.title:title;
        }
        long pinnedAt() { return seasons.get(0).pinnedAt; }
        Season latest() {
            Season result = seasons.get(0);
            for (Season s : seasons) if (s.lastPlayed > result.lastPlayed) result = s;
            return result;
        }
        Season updatedSeason() {
            Season result=seasons.get(0);
            for(Season s:seasons)if(s.updated>result.updated)result=s;
            return result;
        }
        int count() {
            int count = 0;
            for (Season s : seasons) count += s.total;
            return count;
        }
        long latestUpdate() {
            long updated = 0;
            for (Season s : seasons) updated = Math.max(updated, s.updated);
            return updated;
        }
    }

    static final class Season {
        static int seasonOf(JSONObject row){
            Object raw=row.opt("season");
            if(raw instanceof Number){
                double n=((Number)raw).doubleValue();
                return n>0&&n<=Integer.MAX_VALUE&&n==Math.floor(n)?(int)n:0;
            }
            if(raw instanceof String&&((String)raw).matches("[0-9]{1,10}")){
                long n=Long.parseLong((String)raw);
                if(n<=Integer.MAX_VALUE)return (int)n;
            }
            return 0;
        }
        void identify(JSONObject row){
            int value=seasonOf(row);
            if(value>0){number=value;seasonKnown=true;}
        }
        final String source, id, groupId, seriesName, kind, changeLabel;
        String description;
        String title, poster, wide;
        String seriesArt="";
        String artwork(){return poster.isEmpty()?seriesArt:poster;}
        String seriesKey;
        final String watchState;
        final boolean hasUpdate;
        final long addedAt;
        List<Season> related=Collections.emptyList();
        final List<String> tags;
        final long downloaded, bytes;
        final int ready, gaps;
        final boolean waiting, completeLocal;
        int number=1, total, catalogTotal;
        boolean seasonKnown;
        final boolean online, mature;
        final long updated;
        String resumeId = "";
        long lastPlayed, pinnedAt;
        int resumeNumber;
        double ratio;
        long resumeMs, resumeDurationMs;
        private long invalidHistoryAt;
        Season(JSONObject row) { this(row,false); }
        Season(JSONObject row,boolean remote) {
            online=remote;
            mature=rated(row);
            source = row.optString("source");
            id = row.optString("seriesId");
            seriesKey=row.optString("seriesKey","").trim();
            watchState=row.optString("watchState","");
            hasUpdate=Boolean.TRUE.equals(row.opt("hasUpdate"));
            addedAt=Math.max(0,row.optLong("addedAt"));
            groupId=LocalPins.groupId(row);
            pinnedAt=remote?0:LocalPins.time(row);
            identify(row);
            total = Math.max(row.optInt("total"),row.optInt("ready"));
            catalogTotal=remote?total:0;
            title = row.optString("title");
            seriesName=row.optString("seriesName").trim();
            description=row.optString("desc",row.optString("description")).trim();
            kind=row.optString("kind").trim();
            Set<String> labels=new LinkedHashSet<>();
            JSONArray values=row.optJSONArray("tags");
            if(values!=null)for(int i=0;i<values.length();i++) {
                Object value=values.opt(i);
                if(value instanceof String&&!((String)value).trim().isEmpty())labels.add(((String)value).trim());
            }
            tags=Collections.unmodifiableList(new ArrayList<>(labels));
            String landscape=row.optString("wide");
            wide=(online?Directory.imagePath(landscape):POSTER.matcher(landscape).matches())?landscape:"";
            downloaded=Math.max(0,row.optLong("downloadedAt"));
            bytes=Math.max(0,row.optLong("bytes"));
            ready=Math.max(0,row.optInt("ready"));
            gaps=Math.max(0,row.optInt("gaps"));
            JSONObject triage=row.optJSONObject("triage"),facts=row.optJSONObject("facts");
            String reason=facts==null?"":facts.optString("reason");
            waiting=triage!=null&&"wait".equals(triage.optString("kind"));
            completeLocal=!remote&&ready>0&&ready==row.optInt("total")&&!row.optBoolean("orderPending")
                &&gaps==0&&!waiting&&!"disputed".equals(reason)&&!"gap".equals(reason);
            String local = row.optString("cover");
            poster = (online?Directory.imagePath(local):POSTER.matcher(local).matches()) ? local : "";
            long changed=row.optLong("contentUpdatedAt"), added=row.optLong("addedAt");
            updated=Math.max(changed,Math.max(added,downloaded));
            int matches=(changed==updated?1:0)+(added==updated?1:0)+(downloaded==updated?1:0);
            changeLabel=updated==0?"":matches>1?"最近变动":changed==updated?"内容更新":added==updated?"入库":"下载完成";
            for (String key : new String[]{"resume", "merged"}) {
                JSONObject resume = row.optJSONObject(key);
                if(resume==null||resume.optLong("at")<=lastPlayed)continue;
                long pos=millis(resume.optDouble("pos",0)),dur=millis(resume.optDouble("dur",0));
                // Older shelves have a position but no duration. Retain their place
                // in history without inventing a completion state or percentage.
                if(resume.optString("id").isEmpty()||pos==0||!resume.isNull("dur")&&pos>dur){
                    invalidHistoryAt=Math.max(invalidHistoryAt,resume.optLong("at"));
                    continue;
                }
                resumeId=resume.optString("id");
                lastPlayed=resume.optLong("at");
                resumeMs=pos;
                resumeDurationMs=dur;
                ratio=dur>0?(double)pos/dur:0;
            }
            JSONArray anchors=row.optJSONArray("episodes");
            if(anchors!=null && !resumeId.isEmpty())for(int i=0;i<anchors.length();i++){
                JSONArray ep=anchors.optJSONArray(i);
                if(ep!=null && resumeId.equals(ep.optString(0))) {
                    resumeNumber=ep.optInt(1);
                    break;
                }
            }
        }
        private Season(Season s) {
            source=s.source;id=s.id;groupId=s.groupId;seriesName=s.seriesName;
            seriesKey=s.seriesKey;watchState=s.watchState;hasUpdate=s.hasUpdate;addedAt=s.addedAt;related=s.related;
            description=s.description;kind=s.kind;changeLabel=s.changeLabel;
            title=s.title;poster=s.poster;wide=s.wide;tags=s.tags;
            seriesArt=s.seriesArt;
            downloaded=s.downloaded;bytes=s.bytes;ready=s.ready;gaps=s.gaps;
            waiting=s.waiting;completeLocal=s.completeLocal;online=s.online;
            mature=s.mature;updated=s.updated;pinnedAt=s.pinnedAt;
            number=s.number;seasonKnown=s.seasonKnown;total=s.total;catalogTotal=s.catalogTotal;
            copyResume(s);
        }
        Season copy(){return new Season(this);}
        boolean sameSeason(Season other){
            return other!=null&&source.equals(other.source)&&id.equals(other.id)&&mature==other.mature
                &&(!seasonKnown||!other.seasonKnown||number==other.number);
        }
        boolean validPosition(){
            return lastPlayed>0&&invalidHistoryAt<lastPlayed&&!resumeId.trim().isEmpty()
                &&resumeMs>0&&resumeMs<=resumeDurationMs;
        }
        boolean resumable(){return validPosition()&&resumeMs<resumeDurationMs*.95;}
        boolean completed(){return validPosition()&&resumeMs>=resumeDurationMs*.95;}
        int knownTotal(){return catalogTotal>0?catalogTotal:total;}
        // Called on the UI thread after checking the request, account and station.
        // An offline task's total describes the task, not necessarily the entire season.
        void absorb(Season checked){
            if(!sameSeason(checked))return;
            if(checked.seasonKnown){number=checked.number;seasonKnown=true;}
            if(checked.catalogTotal>0){
                catalogTotal=checked.catalogTotal;
                if(online)total=catalogTotal;
            }
            if(checked.lastPlayed>lastPlayed)copyResume(checked);
            else if(checked.lastPlayed==lastPlayed&&resumeId.equals(checked.resumeId)&&resumeMs==checked.resumeMs){
                if(checked.resumeNumber>0)resumeNumber=checked.resumeNumber;
                if(resumeDurationMs==0&&checked.resumeDurationMs>0){
                    resumeDurationMs=checked.resumeDurationMs;ratio=(double)resumeMs/resumeDurationMs;
                }
            }
            invalidHistoryAt=Math.max(invalidHistoryAt,checked.invalidHistoryAt);
        }
        void copyResume(Season other) {
            if(!sameSeason(other))return;
            resumeId=other.resumeId; resumeMs=other.resumeMs; resumeNumber=other.resumeNumber;
            resumeDurationMs=other.resumeDurationMs;invalidHistoryAt=Math.max(invalidHistoryAt,other.invalidHistoryAt);
            ratio=other.ratio; lastPlayed=other.lastPlayed;
        }
        void apply(JSONObject history) {
            if(history==null || !source.equals(history.optString("source")) || !id.equals(history.optString("id")))return;
            int declared=seasonOf(history);
            if(seasonKnown&&declared>0&&declared!=number)return;
            long at=history.optLong("at");
            String episode=history.optString("episodeId");
            long pos=millis(history.optDouble("pos",0)),dur=millis(history.optDouble("dur",0));
            if(at<=0||at<lastPlayed)return;
            // History can supply a missing duration for the same shelf mark.
            if(at==lastPlayed&&(resumeDurationMs>0||!episode.equals(resumeId)||pos!=resumeMs))return;
            if(episode.isEmpty()||pos==0||pos>dur){
                invalidHistoryAt=Math.max(invalidHistoryAt,at);
                return;
            }
            lastPlayed=at;
            if(!resumeId.equals(episode))resumeNumber=0;
            resumeId=episode;
            resumeMs=pos;
            resumeDurationMs=dur;
            ratio=(double)pos/dur;
        }
        String key() { return source + "\n" + id; }
    }

    // A detail visit can cross seasons before the player closes. Project only
    // marks actually advanced by Progress, never a stale mark from browsing.
    static final class VisitHistory {
        private final Map<Season,Long> before=new HashMap<>();
        VisitHistory(Show visit){
            for(Season s:visit.seasons)if(s.online)before.put(s,s.lastPlayed);
        }
        static void restore(Season target,Map<String,Season> local,Map<String,Show> recent){
            if(!target.online)return;
            Season stored=local.get(target.key());
            Show previous=recent.get(target.key());
            if(stored==null&&previous!=null)stored=previous.latest();
            if(stored!=null&&stored.mature==target.mature&&stored.lastPlayed>target.lastPlayed)
                target.copyResume(stored);
        }
        void publish(Map<String,Season> local,Map<String,Show> recent){
            for(Map.Entry<Season,Long> row:before.entrySet()){
                Season played=row.getKey();
                if(played.lastPlayed<=row.getValue())continue;
                Season stored=local.get(played.key());
                if(stored!=null){
                    if(stored.mature==played.mature&&stored.lastPlayed<played.lastPlayed)stored.copyResume(played);
                }else{
                    Show old=recent.get(played.key());
                    if(old==null||old.latest().lastPlayed<played.lastPlayed)
                        recent.put(played.key(),Show.online(played));
                }
            }
        }
    }

    static final class Episode {
        final String id, file, name;
        final int number, side;
        final boolean online;
        long position, when, durationMs;
        boolean complete;
        Episode(JSONObject row, boolean merged) { this(row,merged,false); }
        Episode(JSONObject row, boolean merged,boolean online) {
            this.online=online;
            id = row.optString("id");
            number = merged ? 0 : row.optInt("number");
            file = online?"":row.optString("file");
            side = Math.min(row.optInt("width"),row.optInt("height"));
            name = merged ? "合并长视频" : "第 " + number + " 集";
            durationMs=millis(row.optDouble("dur",0));
            position=millis(row.optDouble("pos",0));
            when = row.optLong("at");
            if(!row.isNull("dur") && position>durationMs){
                position=when=durationMs=0;
            }else complete=row.optBoolean("seen") || durationMs>0 && position>=durationMs*.95;
        }
        // Keep name unchanged for existing history entries and progress uploads.
        String displayName(){return number==0?"长视频":name;}
        long resume() { return complete ? 0 : position; }
        void takeProgress(Episode other){
            if(other.when<=when||!id.equals(other.id)||number!=other.number)return;
            position=other.position;durationMs=other.durationMs;when=other.when;complete=other.complete;
        }
    }

    static final class Detail {
        final ArrayList<Episode> episodes = new ArrayList<>();
        final List<Season> related=new ArrayList<>();
        final HashSet<Integer> ambiguous = new HashSet<>();
        final boolean orderPending,partial,retryable,supplementing;
        final JSONObject localRow;
        private final Season verified;
        final Set<String> invalidIds=new HashSet<>();
        final String desc, title, poster, wide;
        final int numbered, firstGap;
        boolean seasonComplete,seriesComplete;
        String nextSeasonId="";
        Detail(JSONObject row) { this(row,false); }
        Detail(JSONObject row,boolean online){this(row,online,false);}
        Detail(JSONObject row,boolean online,boolean partial) {
            this.partial=partial;retryable=partial;supplementing=false;
            localRow=online?null:row;
            verified=null;
            orderPending = row.optBoolean("orderPending") || row.optBoolean("orderChanged") || row.optBoolean("orderWatch");
            desc = row.optString("desc").trim();
            title=online?row.optString("title").trim():"";
            poster=online?row.optString("cover"):"";
            wide=online?row.optString("wide"):"";
            final Set<Integer> numbers = new HashSet<>();
            final Set<String> ids = new HashSet<>();
            JSONArray rows = row.optJSONArray("episodes");
            if (rows != null) for (int i=0; i<rows.length(); i++) {
                JSONObject entry = rows.optJSONObject(i);
                if (entry == null) continue;
                if (!numbers.add(entry.optInt("number"))) ambiguous.add(entry.optInt("number"));
                String id=entry.optString("id");
                if (!id.isEmpty()&&!ids.add(id))invalidIds.add(id);
                if (online ? !entry.optBoolean("available") : !"ready".equals(entry.optString("status"))) continue;
                Episode episode = new Episode(entry,false,online);
                if (!episode.id.isEmpty() && episode.number > 0 && (online||isFile(episode.file))) episodes.add(episode);
            }
            if (!invalidIds.isEmpty()) {
                Iterator<Episode> it = episodes.iterator();
                while (it.hasNext()){
                    Episode e=it.next();
                    if(invalidIds.contains(e.id)){ambiguous.add(e.number);it.remove();}
                }
            }
            Collections.sort(episodes, (a,b) -> Integer.compare(a.number,b.number));
            numbered=episodes.size();
            // Another season may continue the series numbering (e.g. 51–80).
            // A higher starting number alone is not evidence of missing episodes.
            int expected=numbered>0?episodes.get(0).number:0;
            int missing=0;
            for(int n:numbers)if(n>0&&n<expected&&(missing==0||n<missing))missing=n;
            for(Episode ep:episodes){
                if(ep.number>expected){if(missing==0)missing=expected;break;}
                if(ep.number==expected)expected++;
            }
            firstGap=partial?0:missing>0?missing:numbers.contains(expected)?expected:0;
            JSONObject movie = row.optJSONObject("merged");
            if (!online && movie != null && LOCAL.matcher(movie.optString("file")).matches() && "merged".equals(movie.optString("id")))
                episodes.add(new Episode(movie,true));
        }
        Detail(Season checked,Detail local,Detail remote,boolean partial){
            this(checked,local,remote,partial,false);
        }
        Detail(Season checked,Detail local,Detail remote,boolean partial,boolean supplementing){
            verified=checked;
            this.partial=partial;
            this.supplementing=supplementing;
            retryable=partial&&!supplementing;
            localRow=local==null?null:local.localRow;
            orderPending=local!=null&&local.orderPending||remote!=null&&remote.orderPending;
            desc=remote!=null&&!remote.desc.isEmpty()?remote.desc:local==null?"":local.desc;
            title=remote==null?"":remote.title;
            poster=remote==null?"":remote.poster;
            wide=remote==null?"":remote.wide;
            if(remote!=null)related.addAll(remote.related);
            SeasonCatalog.combine(this,local,remote);
            int count=0,gap=0,previous=0;
            for(Episode ep:episodes){
                if(ep.number==0)continue;
                if(gap==0&&previous>0&&ep.number-previous>1)gap=previous+1;
                previous=ep.number;count++;
            }
            numbered=count;
            firstGap=partial||orderPending||!ambiguous.isEmpty()?0:gap;
            if(!partial&&!orderPending&&remote!=null&&ambiguous.isEmpty()&&invalidIds.isEmpty()&&firstGap==0){
                seasonComplete=remote.seasonComplete;
                seriesComplete=remote.seriesComplete;
                nextSeasonId=remote.nextSeasonId;
            }
        }
        void apply(Season season,boolean guest) {
            if(verified!=null){
                if(!season.sameSeason(verified))return;
                season.absorb(verified);
            }
            // The season chooser gets lightweight rows without artwork. Only
            // fill them from the verified detail response for this season.
            if(season.online){
                if(!title.isEmpty())season.title=title;
                if(!desc.isEmpty())season.description=desc;
                if(season.poster.isEmpty()&&Directory.imagePath(poster))season.poster=poster;
                if(season.wide.isEmpty()&&Directory.imagePath(wide))season.wide=wide;
            }
            for(Episode entry:episodes){
                if(guest){entry.position=entry.when=entry.durationMs=0;entry.complete=false;}
                else if(entry.when>season.lastPlayed&&entry.position>0&&entry.position<=entry.durationMs){
                    season.lastPlayed=entry.when;
                    season.resumeId=entry.id;season.resumeNumber=entry.number;
                    season.resumeMs=entry.position;season.resumeDurationMs=entry.durationMs;
                    season.ratio=(double)entry.position/entry.durationMs;
                }
            }
            int index=index(season.resumeId);
            if(index<0)return;
            Episode ep=episodes.get(index);
            if(season.lastPlayed>=ep.when && season.resumeMs>0 && season.invalidHistoryAt<=season.lastPlayed) {
                if(season.resumeDurationMs==0&&ep.durationMs>0&&season.resumeMs>ep.durationMs)return;
                boolean seen=ep.complete&&season.lastPlayed==ep.when;
                ep.position=season.resumeMs;
                ep.when=season.lastPlayed;
                if(season.resumeDurationMs>0)ep.durationMs=season.resumeDurationMs;
                ep.complete=seen || ep.durationMs>0&&ep.position>=ep.durationMs*.95;
                season.resumeNumber=ep.number;
            }
        }
        int index(String id) {
            if (id != null) for(int i=0; i<episodes.size(); i++) if (episodes.get(i).id.equals(id)) return i;
            return -1;
        }
        int next(int from) {
            if (orderPending || from < 0 || from + 1 >= episodes.size()) return -1;
            int n = episodes.get(from).number;
            return n > 0 && episodes.get(from+1).number == n + 1 && !ambiguous.contains(n) && !ambiguous.contains(n+1)
                ? from + 1 : -1;
        }
        // The merged film is an extra playback option, never a numbered episode.
        // Only report a gap number when the authorized directory establishes it.
        int gap(Season season,int index){
            if(partial||numbered==0||orderPending||!ambiguous.isEmpty())return 0;
            if(index>=0&&index<numbered){
                int here=episodes.get(index).number;
                if(index>0&&here-episodes.get(index-1).number>1)return episodes.get(index-1).number+1;
                if(index+1<numbered&&episodes.get(index+1).number-here>1)return here+1;
            }
            if(firstGap>0)return firstGap;
            if(season.knownTotal()<=numbered)return 0;
            if(episodes.get(0).number==1)return numbered+1;
            return episodes.get(numbered-1).number==season.knownTotal()?1:0;
        }
        boolean hasGap(Season season){
            return !partial&&numbered>0&&(firstGap>0||season.gaps>0||season.knownTotal()>numbered);
        }
        int saved(Season season){
            if(season.invalidHistoryAt>=season.lastPlayed || season.lastPlayed<=0)return -1;
            int index=index(season.resumeId);
            if(index<0)return -1;
            Episode ep=episodes.get(index);
            return ep.when>=season.lastPlayed && (ep.complete ||
                ep.position>0&&ep.position<=ep.durationMs) ? index:-1;
        }
        boolean missingHistory(Season season){
            return (season.lastPlayed>0||season.invalidHistoryAt>0)&&saved(season)<0;
        }
        int continuation(Season season){
            int index=saved(season);
            if(index<0||orderPending||ambiguous.contains(episodes.get(index).number))return -1;
            return episodes.get(index).complete?next(index):index;
        }
        int primary(Season season){
            if(episodes.isEmpty()||orderPending)return -1;
            if(season.lastPlayed>0||season.invalidHistoryAt>0)return continuation(season);
            Episode first=episodes.get(0);
            return first.number==1&&!ambiguous.contains(1)||numbered==0&&first.number==0?0:-1;
        }
        boolean fromStart(Season season,int index){
            return index>=0&&index==primary(season)&&index!=saved(season);
        }
        int preferred(Season season) {
            int start = index(season.resumeId);
            if (start < 0) return episodes.isEmpty() ? -1 : 0;
            int next = next(start);
            return episodes.get(start).complete && next >= 0 ? next : start;
        }
    }
}
