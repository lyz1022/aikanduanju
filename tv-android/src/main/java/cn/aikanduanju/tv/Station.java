package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.JSONException;
import org.json.JSONObject;

// All traffic, including Media3 manifests, media segments and posters, uses this same scoped client.
final class Station {
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    final HttpUrl origin;
    final String site, user;
    final OkHttpClient http;
    final boolean television;

    Station(String address, String site, String user) { this(address,site,user,false); }
    Station(String address, String site, String user, boolean television) {
        String raw = address.trim();
        HttpUrl url = HttpUrl.parse(raw);
        if (url == null || raw.contains("\\") || raw.contains("@") || raw.contains("\n")
                || !"/".equals(url.encodedPath()) || url.query() != null || url.fragment() != null
                || !url.username().isEmpty() || !url.password().isEmpty())
            throw new IllegalArgumentException("请输入完整的站点地址，不要附带密码、路径或参数");
        origin = url;
        this.television=television;
        this.site = television ? "" : site;
        this.user = user;
        http = new OkHttpClient.Builder().connectTimeout(6,TimeUnit.SECONDS).readTimeout(24,TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false)
            .addInterceptor(chain -> {
                Request initial = chain.request();
                if (!accepts(initial.url().toString())) throw new IOException("已拦截站外请求");
                Request.Builder request = initial.newBuilder().header("X-Aikan-Viewing","1");
                if (!"/health".equals(initial.url().encodedPath())) {
                    if (!this.site.isEmpty()) request.header("Authorization","Bearer " + this.site);
                    if (!user.isEmpty()) request.header("X-Auth-Token",user);
                }
                return chain.proceed(request.build());
            }).build();
    }

    String address() { String value = origin.toString(); return value.substring(0,value.length()-1); }
    // Optional metadata reads have their own deadline and cancellation scope.
    // Never cancel the active player's requests when the user moves the focus.
    Station summary(int timeoutMs){return new Station(this,timeoutMs,false,false);}
    Station browse(int timeoutMs){return new Station(this,timeoutMs,true,false);}
    // The online catalogue is supplementary only when this member already has a
    // matching local season. Never shorten the sole source's normal read timeout.
    Station catalogue(boolean supplement){return new Station(this,0,false,supplement);}
    void cancel(){http.dispatcher().cancelAll();}
    private Station(Station parent,int timeoutMs,boolean browse,boolean supplement){
        origin=parent.origin;site=parent.site;user=parent.user;television=parent.television;
        http=parent.http.newBuilder().dispatcher(new Dispatcher()).callTimeout(timeoutMs,TimeUnit.MILLISECONDS)
            .addInterceptor(chain->{
                Request req=chain.request();
                String path=req.url().encodedPath();
                boolean allowed=browse?
                    ("/api/tv/home".equals(path)||"/api/tv/category".equals(path)
                    ||"/api/tv/search".equals(path)||"/api/tv/recommend".equals(path)
                    ||"/api/tv/updates".equals(path)):
                    ("/api/tv/detail".equals(path)
                    ||"/api/offline".equals(path)&&"season".equals(req.url().queryParameter("view")));
                if(!"GET".equals(req.method())||!allowed)throw new IOException("请返回后重试");
                if(supplement&&"/api/tv/detail".equals(path))
                    return chain.withReadTimeout(3000,TimeUnit.MILLISECONDS).proceed(req);
                return chain.proceed(req);
            }).build();
    }
    // A preview can only read a season, request its exact playback ticket and consume media.
    // Keep cancellation separate from posters, account traffic and confirmed playback.
    Station preview() {return new Station(this);}
    // Resolve a single confirmed episode without cancelling parallel account or poster requests.
    Station playbackTicket(){return new Station(this,12000);}
    private Station(Station parent,int timeout){
        origin=parent.origin;site=parent.site;user=parent.user;television=parent.television;
        http=parent.http.newBuilder().dispatcher(new Dispatcher()).callTimeout(timeout,TimeUnit.MILLISECONDS)
            .addInterceptor(chain->{
                Request req=chain.request();
                if(!"POST".equals(req.method())||!"/api/tv/play".equals(req.url().encodedPath()))
                    throw new IOException("无效的播放请求");
                return chain.proceed(req);
            }).build();
    }
    private Station(Station parent) {
        origin=parent.origin;site=parent.site;user=parent.user;television=parent.television;
        http=parent.http.newBuilder().dispatcher(new Dispatcher()).callTimeout(8,TimeUnit.SECONDS)
            .addInterceptor(chain->{
                Request req=chain.request();
                String path=req.url().encodedPath();
                boolean read="GET".equals(req.method()) || "HEAD".equals(req.method());
                boolean metadata="/api/offline".equals(path) && "season".equals(req.url().queryParameter("view"));
                boolean ticket="POST".equals(req.method()) && "/api/tv/play".equals(path);
                if(!ticket && !(read && (metadata || Library.isFile(path) || path.startsWith("/api/tv/asset/"))))
                    throw new IOException("预览请求超出范围");
                // A limited account needs a metered player. Never opt into that flow for a silent preview.
                return chain.proceed(req.newBuilder().removeHeader("X-Aikan-Viewing").build());
            }).build();
    }
    boolean accepts(String candidate) {
        HttpUrl url = HttpUrl.parse(candidate);
        return url != null && url.scheme().equals(origin.scheme()) && url.host().equals(origin.host())
            && url.port() == origin.port() && url.username().isEmpty() && url.password().isEmpty()
            && (url.encodedPath().startsWith("/api/") || "/health".equals(url.encodedPath()));
    }

    static final class Denied extends IOException {
        final int code;
        Denied() { this(403); }
        Denied(int code) { super("请重新验证站点口令或账号权限");this.code=code; }
    }

    static final class Limit extends IOException {
        Limit(String message) { super(message); }
    }
    static final class Unavailable extends IOException {
        Unavailable(){super("服务暂不可用");}
    }
    // 只识别服务明确返回的时长错误。普通 403 仍按原来的平台撤权流程处理。
    static String limitMessage(byte[] body) {
        if(body==null || body.length>4096)return null;
        try{
            JSONObject data=new JSONObject(new String(body,java.nio.charset.StandardCharsets.UTF_8));
            String code=data.optString("code"),message=data.optString("message",data.optString("error"));
            if(!"WATCH_LIMIT".equals(code)&&!"PROTECTED".equals(code))return null;
            if(Viewing.DAILY.equals(message)||"daily".equals(data.optString("reason")))return Viewing.DAILY;
            if(Viewing.WINDOW.equals(message)||"window".equals(data.optString("reason")))return Viewing.WINDOW;
            if("WATCH_LIMIT".equals(code))return Viewing.UNAVAILABLE;
        }catch(JSONException invalid){ /* The response is not a viewing policy. */ }
        return null;
    }

    interface Rejection {void reject(String limit);}
    // Media3 可能先重试分片，收到明确的限时答复就停止缓冲。沿用同源拦截器与连接池。
    OkHttpClient playback(Rejection listener) {
        return http.newBuilder().addInterceptor(chain->{
            Response response=chain.proceed(chain.request());
            if(response.code()==403 && response.body()!=null){
                try{
                    String message=limitMessage(response.peekBody(4097).bytes());
                    if(message!=null)listener.reject(message);
                }catch(IOException error){response.close();throw error;}
            }
            return response;
        }).build();
    }

    JSONObject json(String path) throws IOException, JSONException { return call("GET",path,null); }
    JSONObject call(String method, String path, JSONObject body) throws IOException, JSONException {
        RequestBody content = body != null ? RequestBody.create(body.toString(),JSON) : null;
        Request request = new Request.Builder().url(address()+path).method(method,content).build();
        Call call=http.newCall(request);
        if(Viewing.PATH.equals(path))call.timeout().timeout(3500,TimeUnit.MILLISECONDS);
        try (Response response = call.execute()) {
            if(response.code()==403 && response.body()!=null){
                String message;
                try{message=limitMessage(response.peekBody(4097).bytes());}
                catch(IOException unavailable){throw new Denied(403);}
                if(message!=null)throw new Limit(message);
            }
            if (response.code() == 401 || response.code() == 403) throw new Denied(response.code());
            if (response.code() == 404) throw new Directory.Missing();
            if (response.code() == 429) {
                long delay=60;
                try{delay=Long.parseLong(response.header("Retry-After","60"));}catch(NumberFormatException ignored){}
                throw new Directory.Throttled(delay);
            }
            if(response.code()==503&&television&&"/api/tv/detail".equals(request.url().encodedPath())
                    &&response.body()!=null){
                // tv-http checks the actor again after retrieving a directory.
                // An ownership/revision change is not an upstream outage.
                byte[] bytes=response.peekBody(4097).bytes();
                if(bytes.length<=4096)try{
                    JSONObject info=new JSONObject(new String(bytes,java.nio.charset.StandardCharsets.UTF_8));
                    if("BUSY".equals(info.optString("code")))throw new Denied(503);
                }catch(JSONException other){ /* Ordinary 503 without a TV error envelope. */ }
            }
            if (response.code()>=500)throw new Unavailable();
            if (!response.isSuccessful() || response.body() == null) throw new IOException("服务暂不可用");
            ResponseBody data = response.body();
            if (data.contentLength() > 8*1024*1024 || data.source().request(8*1024*1024+1))
                throw new IOException("返回的数据过大");
            return new JSONObject(data.string());
        }
    }

    JSONObject season(Library.Season season,Directory directory) throws Exception {
        if(!directory.local(season.source))throw new Denied();
        HttpUrl query = origin.newBuilder().addQueryParameter("view","season")
            .addQueryParameter("source",season.source).addQueryParameter("seriesId",season.id)
            .addQueryParameter("adult",directory.localAdult&&season.mature?"1":"0").build();
        org.json.JSONArray rows = json("/api/offline?"+query.encodedQuery()).getJSONArray("items");
        for (int i = 0; i < rows.length(); i++) {
            JSONObject item = rows.optJSONObject(i);
            if ((season.mature?directory.allowedLocal(item):directory.allowed(item)) && season.source.equals(item.optString("source"))
                && season.id.equals(item.optString("seriesId"))) return item;
        }
        throw new IOException("未找到本季");
    }
}
