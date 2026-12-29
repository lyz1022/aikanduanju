package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import java.util.regex.Pattern;
import org.json.*;
import okhttp3.HttpUrl;

// Every catalog request is explicitly scoped to a platform in this session's server response.
final class Directory {
    final LinkedHashMap<String,String> sources=new LinkedHashMap<>();
    private final Set<String> localIds=new HashSet<>();
    private final boolean legacy;
    final boolean local, adult, localAdult, mayConfirm, sync, viewing, limited, favorites, updates;
    final String name;
    final long actor;

    static final class Missing extends IOException {}
    static final class Throttled extends IOException {
        final long seconds;
        Throttled(long delay){ seconds=Math.max(1,Math.min(86400,delay)); }
    }
    private static IOException invalid(){return new IOException("片源信息已变化，请返回重新选择");}

    static Directory fetch(Station station,boolean confirmed)throws Exception {
        return fetch(station,confirmed,false);
    }
    static Directory fetch(Station station,boolean confirmed,boolean localOnly)throws Exception {
        try {
            JSONObject identity=station.json("/api/tv/me"+(confirmed?"?adult=1":""));
            if (!station.user.isEmpty() && identity.optJSONObject("user")==null)throw new Station.Denied();
            return new Directory(identity,confirmed,localOnly);
        } catch(Missing oldServer) {
            if(station.television)throw oldServer;
            String login=station.user.isEmpty()?"访客":station.json("/api/auth/me").getJSONObject("user").getString("username");
            return new Directory(login);
        }
    }
    private Directory(String name) {
        this.name=name;actor=0;legacy=local=true;adult=localAdult=mayConfirm=sync=viewing=limited=favorites=updates=false;
    }
    Directory(JSONObject identity,boolean confirmed)throws JSONException{
        this(identity,confirmed,false);
    }
    Directory(JSONObject identity,boolean confirmed,boolean localOnly)throws JSONException{
        legacy=false;
        JSONObject user=identity.optJSONObject("user");
        name=user==null?"访客":user.getString("username");
        actor=user==null?0:user.optLong("id");
        JSONObject p=identity.getJSONObject("permissions");
        local=p.optBoolean("local");
        viewing=p.optBoolean("viewing",false);
        limited=viewing && p.optBoolean("limited",false);
        mayConfirm=p.optBoolean("adult");
        // Consent from the local eye must never enlarge online search or related-season scopes.
        localAdult=confirmed&&mayConfirm;
        adult=localAdult&&!localOnly;
        sync=p.optBoolean("sync");
        favorites=actor<0&&Boolean.TRUE.equals(p.opt("favorites"));
        updates=actor<0&&Boolean.TRUE.equals(p.opt("updates"));
        JSONArray platforms=p.getJSONArray("platforms");
        for(int i=0;i<platforms.length();i++){
            JSONObject row=platforms.optJSONObject(i);
            if(row==null || !allowed(row))continue;
            String id=row.optString("id"), label=row.optString("name").trim();
            if(id.matches("[A-Za-z0-9._-]{1,80}") && !label.isEmpty())sources.put(id,label);
        }
        JSONArray localSources=p.optJSONArray("localSources");
        if(localSources==null)localIds.addAll(sources.keySet());
        else for(int n=0;n<localSources.length();n++)localIds.add(localSources.optString(n));
    }

    // Compare the complete permission snapshot, including platform order and display names.
    // Any change invalidates the old shelf and history projection before drawing another menu.
    boolean sameAs(Directory next) {
        return actor==next.actor && name.equals(next.name) && legacy==next.legacy && local==next.local
            && adult==next.adult && localAdult==next.localAdult && mayConfirm==next.mayConfirm && sync==next.sync
            && viewing==next.viewing && limited==next.limited && favorites==next.favorites && updates==next.updates
            && localIds.equals(next.localIds) && sources.equals(next.sources)
            && new ArrayList<>(sources.keySet()).equals(new ArrayList<>(next.sources.keySet()));
    }

    boolean online(String source){return sources.containsKey(source);}
    boolean local(String source){return local && (legacy || localIds.contains(source));}
    boolean allowed(JSONObject row){
        return row!=null && !row.optBoolean("hidden") &&
            (adult || !row.optBoolean("adult") && row.optInt("adult")!=1 && !row.optBoolean("isAdult") && row.optInt("isAdult")!=1);
    }
    boolean allowedLocal(JSONObject row){
        return row!=null&&!row.optBoolean("hidden")&&(localAdult||allowed(row));
    }
    JSONArray shelf(JSONArray input) {
        JSONArray rows=new JSONArray();
        for(int i=0;i<input.length();i++) {
            JSONObject row=input.optJSONObject(i);
            if(allowedLocal(row) && local(row.optString("source")))rows.put(row);
        }
        return rows;
    }

    private static String query(HttpUrl.Builder b) {return "?"+b.build().encodedQuery();}
    private HttpUrl.Builder request(Station station,String source)throws IOException{
        if(!online(source))throw new Station.Denied();
        HttpUrl.Builder b=station.origin.newBuilder().addQueryParameter("source",source);
        if(adult)b.addQueryParameter("adult","1");
        return b;
    }
    static final class Page {
        final List<Library.Show> rows;
        final boolean hasMore,continueExtra;
        final OnlineCatalog menu;
        private final Map<String,Integer> ranks;
        Page(List<Library.Show> rows,boolean more,OnlineCatalog menu,Map<String,Integer> ranks){
            this(rows,more,menu,ranks,false);
        }
        private Page(List<Library.Show> rows,boolean more,OnlineCatalog menu,Map<String,Integer> ranks,boolean extra){
            this.rows=rows;hasMore=more;this.menu=menu;this.ranks=ranks;continueExtra=extra;
        }
        int rank(Library.Show show){
            Integer rank=ranks.get(show.key);
            return rank==null?0:rank;
        }
    }
    private HttpUrl.Builder listQuery(Station station,String source,int page)throws IOException{
        if(page<1||page>500)throw new IOException("页码超出范围");
        return request(station,source).addQueryParameter("page",String.valueOf(page));
    }
    Page page(Station station,String source,String keyword,int page)throws Exception{
        return page(station,source,keyword,page,false);
    }
    Page page(Station station,String source,String keyword,int page,boolean continueExtra)throws Exception{
        HttpUrl.Builder req=listQuery(station,source,page);
        boolean search=!keyword.isEmpty();
        if(search)req.addQueryParameter("q",keyword);
        if(search&&page>1&&continueExtra)req.addQueryParameter("extra","1");
        JSONObject response=station.json((search?"/api/tv/search":"/api/tv/home")+query(req));
        return list(source,response,search?null:new OnlineCatalog(this,source,response),null);
    }
    Page recommend(Station station,OnlineCatalog menu,int page)throws Exception{
        menu.check(this);
        if(!menu.supportsRecommend)throw new IOException("没有独立的推荐入口");
        JSONObject response=station.json("/api/tv/recommend"+query(listQuery(station,menu.source,page)));
        if(!menu.recommendTid.isEmpty()&&!menu.recommendTid.equals(response.optString("tid",menu.recommendTid)))throw invalid();
        return list(menu.source,response,menu,null);
    }
    Page category(Station station,OnlineCatalog menu,OnlineCatalog.Section section,
            Map<String,String> filters,int page)throws Exception{
        menu.check(this);
        if(section==null||menu.byId.get(section.id)!=section)throw invalid();
        JSONObject selected=section.encode(filters);
        HttpUrl.Builder req=listQuery(station,menu.source,page).addQueryParameter("tid",section.id);
        if(selected.length()>0)req.addQueryParameter("extend",selected.toString());
        JSONObject response=station.json("/api/tv/category"+query(req));
        return list(menu.source,response,menu,section);
    }
    private Page list(String source,JSONObject response,OnlineCatalog menu,OnlineCatalog.Section section)throws Exception{
        if(!source.equals(response.optString("source",source)))throw invalid();
        if(section!=null&&!section.id.equals(response.optString("tid",section.id)))throw invalid();
        JSONArray items=response.getJSONArray("items");
        Map<String,Integer> ranks=new HashMap<>();
        List<Library.Show> rows=readShows(source,items,section!=null&&section.ranked()?ranks:null);
        return new Page(rows,response.optBoolean("hasMore"),menu,ranks,
            menu==null&&Boolean.TRUE.equals(response.opt("continueExtra")));
    }
    List<Library.Show> shows(String source,JSONArray items)throws JSONException{
        return readShows(source,items,null);
    }
    private List<Library.Show> readShows(String source,JSONArray items,Map<String,Integer> ranks)throws JSONException{
        ArrayList<Library.Show> result=new ArrayList<>();
        if(!online(source))return result;
        Set<String> ids=new HashSet<>();
        for(int i=0;i<items.length();i++){
            JSONObject row=items.optJSONObject(i);
            if(!allowed(row) || !source.equals(row.optString("source",source)))continue;
            String id=row.optString("id"),title=row.optString("title").trim();
            if(id.isEmpty() || title.isEmpty() || !ids.add(id))continue;
            Library.Show show=new Library.Show(source+"\n"+id,title);
            Library.Season selected=onlineSeason(row,source,title);
            show.seasons.add(selected);
            JSONArray related=row.optJSONArray("seasons");
            if(related!=null&&!selected.mature){
                List<Library.Season> choices=new ArrayList<>();
                for(int n=0;n<related.length();n++){
                    JSONObject other=related.optJSONObject(n);
                    if(!allowed(other)||Library.rated(other)||!Boolean.TRUE.equals(other.opt("playable"))
                        ||!source.equals(other.optString("source",source))||other.optString("id").isEmpty()
                        ||Library.Season.seasonOf(other)==0)continue;
                    Library.Season option=onlineSeason(other,source,title);
                    if(option.seriesKey.isEmpty())option.seriesKey=selected.seriesKey;
                    if(!selected.seriesKey.isEmpty()&&!option.seriesKey.equals(selected.seriesKey))continue;
                    choices.add(option);
                }
                selected.related=Collections.unmodifiableList(choices);
            }
            if(ranks!=null){
                Object value=row.opt("rank");
                if(value instanceof Number){
                    double rank=((Number)value).doubleValue();
                    if(rank>0&&rank<=Integer.MAX_VALUE&&rank==Math.floor(rank))ranks.put(show.key,(int)rank);
                }
            }
            result.add(show);
        }
        return result;
    }
    private Library.Season onlineSeason(JSONObject row,String source,String title)throws JSONException{
        JSONObject data=new JSONObject().put("source",source).put("seriesId",row.getString("id"))
            .put("adult",row.optBoolean("adult") || row.optInt("adult")==1 || row.optBoolean("isAdult") || row.optInt("isAdult")==1)
            .put("season",row.opt("season")).put("title",row.optString("title",title))
            .put("total",row.optInt("totalEpisodes")).put("cover",row.optString("cover"));
        for(String key:new String[]{"tags","kind","wide","description","desc","seriesKey","watchState","hasUpdate"}){
            if(!row.isNull(key))data.put(key,row.get(key));
        }
        return new Library.Season(data,true);
    }
    JSONObject seasonRow(Station station,Library.Season season)throws Exception{
        return station.json("/api/tv/detail"+query(request(station,season.source).addQueryParameter("id",season.id)));
    }
    Library.Detail load(Library.Show show,Library.Season season,JSONObject row)throws Exception{
        Library.Detail detail=detail(season,row);
        JSONArray related=row.optJSONArray("seasons");
        String nextId=row.optString("nextSeasonId","");
        int matches=0;
        if(related!=null) {
            for(int i=0;i<related.length();i++){
                JSONObject other=related.optJSONObject(i);
                if(!allowed(other) || !other.optBoolean("playable",true) || other.optString("id").isEmpty()
                    || !season.source.equals(other.optString("source",season.source)))continue;
                if(other.optString("id").equals(season.id)){
                    identify(season,other);
                }else if(Library.Season.seasonOf(other)>0){
                    Library.Season option=onlineSeason(other,season.source,show.title);
                    if(option.seriesKey.isEmpty())option.seriesKey=season.seriesKey;
                    if(!season.seriesKey.isEmpty()&&!season.seriesKey.equals(option.seriesKey))continue;
                    detail.related.add(option);
                    if(season.seasonKnown&&option.number==season.number+1){
                        matches++;
                        if(detail.seasonComplete&&!detail.seriesComplete&&nextId.equals(option.id)
                                &&Boolean.TRUE.equals(other.opt("playable")))detail.nextSeasonId=option.id;
                    }
                }
            }
        }
        if(matches!=1)detail.nextSeasonId="";
        return detail;
    }
    private static void identify(Library.Season season,JSONObject row)throws IOException{
        int declared=Library.Season.seasonOf(row);
        if(declared>0&&season.seasonKnown&&declared!=season.number)throw invalid();
        season.identify(row);
    }
    Library.Detail detail(Library.Season season,JSONObject row)throws IOException,JSONException{
        if(!allowed(row) || !online(season.source) || !season.source.equals(row.optString("source"))
            || !season.id.equals(row.optString("id")))throw invalid();
        identify(season,row);
        season.catalogTotal=Math.max(0,row.optInt("totalEpisodes",season.catalogTotal));
        if(season.online)season.total=season.catalogTotal;
        String series=row.optString("seriesKey","").trim();
        if(!series.isEmpty()){
            // A verified local table can start later than the provider's table.
            // The current provider table follows the source, season ID and number check.
            season.seriesKey=series;
        }
        Library.Detail detail=new Library.Detail(row,true);
        if(!detail.orderPending&&detail.ambiguous.isEmpty()&&detail.invalidIds.isEmpty()&&detail.firstGap==0
                &&detail.numbered>0&&detail.episodes.get(0).number>0
                &&(season.catalogTotal==0||detail.numbered==season.catalogTotal)){
            detail.seasonComplete=Boolean.TRUE.equals(row.opt("seasonComplete"));
            detail.seriesComplete=detail.seasonComplete&&Boolean.TRUE.equals(row.opt("seriesComplete"));
        }
        return detail;
    }

    static final class Variant {
        final String path, label;
        final boolean hls;
        Variant(JSONObject row,boolean local)throws IOException{
            path=row.optString("url");
            if(!mediaPath(path,local))throw invalid();
            hls=row.optBoolean("hls") || "hls".equalsIgnoreCase(row.optString("type")) ||
                "m3u8".equalsIgnoreCase(row.optString("type")) || path.contains(".m3u8");
            String supplied=row.optString("label").trim();
            if(supplied.isEmpty() && row.optInt("height")>0)supplied=row.optInt("height")+"P";
            label=supplied.isEmpty()?"默认画质":supplied;
        }
    }
    static final class Video {
        final boolean local;
        final int side;
        final ArrayList<Variant> options=new ArrayList<>();
        // A new ticket can change stream URLs and their order. Only match a unique quality.
        int matchVariant(String label) {
            if(label.isEmpty()||"默认画质".equals(label))return 0;
            int match=-1;
            for(int i=0;i<options.size();i++){
                if(!label.equals(options.get(i).label))continue;
                if(match>=0)return 0;
                match=i;
            }
            return Math.max(0,match);
        }
        Video(JSONObject response,String source,String series,String episode)throws IOException{
            if(!source.equals(response.optString("source",source)) || !series.equals(response.optString("id",series))
                || !episode.equals(response.optString("episodeId",episode)))throw invalid();
            local=response.optBoolean("local");
            side=Math.min(response.optInt("width"),response.optInt("height"));
            Variant first=new Variant(response,local);
            Set<String> paths=new HashSet<>();
            options.add(first);paths.add(first.path);
            JSONArray variants=response.optJSONArray("options");
            if(variants!=null && !local)for(int n=0;n<variants.length();n++){
                JSONObject option=variants.optJSONObject(n);
                if(option==null)continue;
                Variant v=new Variant(option,false);
                if(first.path.equals(v.path))options.set(0,v);
                else if(paths.add(v.path))options.add(v);
            }
        }
    }
    Video play(Station station,Library.Season season,Library.Episode episode)throws Exception{
        if(!episode.online)throw new Station.Denied();
        return play(station,season,episode.id);
    }
    Video play(Station station,Library.Season season,String episodeId)throws Exception{
        if(!online(season.source)||episodeId==null||episodeId.isEmpty())throw new Station.Denied();
        JSONObject b=new JSONObject().put("source",season.source).put("id",season.id).put("episodeId",episodeId);
        if(adult)b.put("adult",true);
        JSONObject response=station.call("POST","/api/tv/play",b);
        Video play=new Video(response,season.source,season.id,episodeId);
        if(play.local && !local(season.source))throw new Station.Denied();
        return play;
    }
    private static final Pattern UNSAFE=Pattern.compile("(?i)(?:\\\\|#|(?:^|/)\\.\\.(?:/|$)|%2e|%5c|[?&](?:at|token|password|pin)=|[\\r\\n])");
    static boolean imagePath(String path){
        return path.length()<=2048 && !UNSAFE.matcher(path).find()
            && (path.startsWith("/api/tv/asset/") || path.startsWith("/api/offline/poster/"));
    }
    static boolean mediaPath(String path,boolean local) {
        if(path.length()>8192 || UNSAFE.matcher(path).find())return false;
        if(local)return Library.isFile(path);
        return path.startsWith("/api/tv/asset/");
    }
}
