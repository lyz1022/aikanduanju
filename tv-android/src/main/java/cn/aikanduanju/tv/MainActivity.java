package cn.aikanduanju.tv;

import android.app.Activity;
import android.graphics.*;
import android.os.*;
import android.text.InputType;
import android.util.TypedValue;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

import static cn.aikanduanju.tv.Ui.*;

public final class MainActivity extends Activity {
    final ExecutorService io = Executors.newFixedThreadPool(2);
    final ExecutorService reports = Executors.newSingleThreadExecutor();
    // 只有支持观看时长的站点才启动。慢速进度写入不能阻塞时段核对。
    final ExecutorService pulses = Executors.newSingleThreadExecutor();
    final Posters posters = new Posters();
    final Diagnostics diagnostic = new Diagnostics();
    final Handler main = new Handler(Looper.getMainLooper());
    final HistoryPreview preview = new HistoryPreview(this);
    private RemoteSounds sounds;
    void menuChanged(){
        if(!stopped&&!covered&&player==null&&sounds!=null&&hasWindowFocus())sounds.menu();
    }
    private LibraryView library;
    Vault vault;
    Directory directory;
    UserSelect selector;
    private boolean chooser, adultRequested;
    private String lastAccount="";
    private long leftAt;
    private static final long RELOCK_MS=120000L;
    Ui ui;
    int avatarResource;
    Station station;
    TvPlayer player;
    boolean localHls, stopped, family;
    private Runnable goBack;
    private int generation;
    private final LoginKeys loginKeys=new LoginKeys();
    private final Runnable clearLoginDigit=loginKeys::clearDigit;
    private boolean covered;
    private int consumedKey=KeyEvent.KEYCODE_UNKNOWN;
    void consumeUntilRelease(int key){consumedKey=key;}

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        immersive();
        if(Build.VERSION.SDK_INT>=33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                ()->{ if(library!=null&&library.cancelRemoval()||preview.stopForBack())return;
                    if(goBack!=null)goBack.run();else finish(); });
        }
        FrameLayout stage = new FrameLayout(this);
        stage.setBackgroundColor(BG);
        setContentView(stage);
        ui = new Ui(this,stage);
        sounds=new RemoteSounds(this);
        vault = new Vault(this);
        stage.post(()->{
            ui.fit();
            loading("正在打开片库", this::finish);
            final int request = generation;
            io.execute(()->{
                Vault.Saved saved = vault.load();
                runOnUiThread(()->{
                    if(!current(request)) return;
                    if(saved==null)site("",null);
                    else {
                        lastAccount=saved.last;
                        chooser=saved.chooser;
                        accounts(saved.station,!saved.chooser);
                    }
                });
            });
        });
    }

    private void immersive() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            |View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN|View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            |View.SYSTEM_UI_FLAG_FULLSCREEN|View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }

    @Override public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if(focus)immersive();
        else {
            preview.stop();
            if(library!=null)library.cancelHold();
            if(player!=null)player.cancelSeek();
        }
    }

    Runnable backAction(){return goBack;}
    void backAction(Runnable action) { goBack=action; }
    FrameLayout screen(Runnable back) {
        loginKeys.leave();
        preview.stop();
        if(library!=null)library.cancelSummary();
        generation++;
        selector=null;
        if(!BuildConfig.DEBUG && (family || chooser))getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        posters.clearRequests();
        goBack=back;
        ui.stage.removeAllViews();
        return ui.layer(BG);
    }
    boolean current(int request) { return !isDestroyed() && !isFinishing() && request==generation; }
    int request() { return generation; }
    boolean canAutoStart(){return !stopped&&!covered&&hasWindowFocus();}

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        int key=event.getKeyCode();
        if(consumedKey!=KeyEvent.KEYCODE_UNKNOWN&&key==consumedKey){
            if(event.getAction()==KeyEvent.ACTION_UP){consumedKey=KeyEvent.KEYCODE_UNKNOWN;return true;}
            if(event.getRepeatCount()>0)return true;
            consumedKey=KeyEvent.KEYCODE_UNKNOWN;
        }
        if(loginKeys.consume(key,event.getAction(),event.getRepeatCount(),event.getEventTime())){
            if(loginKeys.hasDigit()){
                main.removeCallbacks(clearLoginDigit);
                main.postDelayed(clearLoginDigit,LoginKeys.QUIET_MS);
            }
            return true;
        }
        if(covered){
            if(key==KeyEvent.KEYCODE_VOLUME_UP||key==KeyEvent.KEYCODE_VOLUME_DOWN||key==KeyEvent.KEYCODE_VOLUME_MUTE)return false;
            if(key==KeyEvent.KEYCODE_BACK&&event.getAction()==KeyEvent.ACTION_UP&&!stopped)switchAccount();
            return true;
        }
        if (player!=null && player.key(event)) return true;
        if (selector!=null && selector.key(event))return true;
        boolean back=key==KeyEvent.KEYCODE_BACK||key==KeyEvent.KEYCODE_ESCAPE||
            key==KeyEvent.KEYCODE_DEL && !(getCurrentFocus() instanceof EditText);
        if (back && goBack!=null) {
            if(library!=null&&library.cancelRemoval()){
                if(event.getAction()==KeyEvent.ACTION_DOWN)consumeUntilRelease(key);
                return true;
            }
            if (event.getAction()==KeyEvent.ACTION_UP && !event.isCanceled() && !preview.stopForBack()) goBack.run();
            return true;
        }
        if (event.getAction()==KeyEvent.ACTION_DOWN && key>=KeyEvent.KEYCODE_DPAD_UP && key<=KeyEvent.KEYCODE_DPAD_RIGHT) {
            ui.markFocus(event.getEventTime());
        }
        View before=getCurrentFocus();
        boolean horizontal=player==null&&selector==null&&!stopped&&event.getAction()==KeyEvent.ACTION_DOWN
            &&(key==KeyEvent.KEYCODE_DPAD_LEFT||key==KeyEvent.KEYCODE_DPAD_RIGHT)
            &&RemoteSounds.isMenuItem(before);
        boolean handled=(player==null&&selector==null&&!stopped&&beforeLayout(before,event))
            ||super.dispatchKeyEvent(event);
        // Ignore blocked moves, poster navigation, text input and automatic focus restoration.
        if(horizontal){
            View after=getCurrentFocus();
            if(before!=after&&RemoteSounds.isMenuItem(after))menuChanged();
        }
        return handled;
    }
    void dismissKeyboard(View field) {
        InputMethodManager keyboard=getSystemService(InputMethodManager.class);
        if(keyboard!=null)keyboard.hideSoftInputFromWindow(field.getWindowToken(),0);
    }

    private FrameLayout form(String heading,String hint,Runnable back) {
        FrameLayout root=screen(back);
        ImageView mark=ui.put(root,new ImageView(this),224,57,37,37);
        mark.setImageResource(R.drawable.brand);
        ui.label(root,heading,273,50,475,52,28,INK,true);
        ui.label(root,hint,226,107,546,32,16,MUTED,false);
        return root;
    }
    EditText text(FrameLayout root,int y,String hint,boolean secret,int action) {
        EditText value=ui.put(root,new EditText(this),224,y,512,47);
        value.setHint(hint);
        value.setSingleLine(true);
        value.setTextColor(INK);
        value.setHintTextColor(MUTED);
        value.setPadding(ui.u(14),0,ui.u(14),0);
        value.setBackground(ui.box(PANEL,0,8));
        value.setTextSize(TypedValue.COMPLEX_UNIT_PX,ui.u(18));
        value.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            |(secret?InputType.TYPE_TEXT_VARIATION_PASSWORD:InputType.TYPE_TEXT_VARIATION_URI));
        value.setSaveEnabled(false);
        value.setImeOptions(action|EditorInfo.IME_FLAG_NO_EXTRACT_UI|EditorInfo.IME_FLAG_NO_FULLSCREEN);
        value.setOnFocusChangeListener((v,focus)->v.setBackground(ui.box(PANEL,focus?INK:0,8)));
        return value;
    }
    void site(String address,String warning) {
        Runnable back=station!=null?this::settings:this::finish;
        FrameLayout root=form("连接爱看短剧","输入自家服务地址，包含 http:// 或 https:// 和端口。",back);
        EditText host=text(root,171,"服务地址",false,EditorInfo.IME_ACTION_NEXT);
        host.setText(address);
        host.setSelection(host.length());
        TextView help=ui.label(root,warning==null?"仅连接你信任的站点。推荐使用 HTTPS。":warning,224,242,520,55,16,MUTED,false);
        help.setMaxLines(2);
        TextView next=ui.button(root,"下一步",224,327,238,48,true,()->{
            try {
                Station target=new Station(host.getText().toString(),"","");
                dismissKeyboard(host);
                accounts(target,false);
            }
            catch(IllegalArgumentException invalid){ help.setText("地址有误，请只填写站点地址和端口。"); }
        });
        ui.button(root,"返回",480,327,256,48,false,back);
        host.setOnEditorActionListener((v,a,e)->{ dismissKeyboard(host); focus(next); return true; });
        focus(host);
    }
    void refreshAccounts(Station dest){accounts(dest,false);}
    private void accounts(Station stored,boolean legacy){
        Station dest=new Station(stored.address(),"","");
        Runnable back=()->site(dest.address(),null);
        loading("正在读取电视账号",back);
        int request=generation;
        io.execute(()->{
            try{
                JSONObject info=health(dest);
                JSONArray users;
                try{users=dest.json("/api/tv/accounts").getJSONArray("items");}
                catch(Directory.Missing unavailable) {
                    if(info.optBoolean("accountsRequired"))throw unavailable;
                    if(legacy) {
                        load(request,stored,info,false,"");
                    } else runOnUiThread(()->{
                        if(!current(request))return;
                        if(chooser)error("本站暂时无法验证电视账号",()->accounts(dest,false),back);
                        else personal(dest,true,back,"");
                    });
                    return;
                }
                runOnUiThread(()->{
                    if(!current(request))return;
                    chooser=true;
                    family=info.optBoolean("familyEnabled");
                    new UserSelect(this,dest,users,family,lastAccount,info.optBoolean("accountsRequired")).choose();
                });
            }catch(Exception failure){
                runOnUiThread(()->{
                    if(!current(request))return;
                    if(failure instanceof Station.Denied && legacy)denied(stored);
                    else error("无法读取电视账号，请检查站点连接",()->accounts(stored,legacy),back);
                });
            }
        });
    }

    interface LoginError { void accept(Exception e); }
    void authenticate(Station dest,String id,String pin,int avatar,LoginError fail,Runnable back){
        signingIn("正在登录",avatar,back);
        int request=generation;
        io.execute(()->{
            Station account=null;
            try {
                JSONObject auth=dest.call("POST","/api/tv/login",new JSONObject().put("id",id).put("pin",pin));
                String token=auth.getString("token");
                if(!token.startsWith("tv_"))throw new Station.Denied();
                account=new Station(dest.address(),"",token,true);
                loadProfile(request,account,health(dest),true,id,Directory.fetch(account,false),current->{
                    avatarResource=avatar;
                    current.home();
                });
            }catch(Exception failure){
                if(account!=null)revoke(account);
                runOnUiThread(()->{if(current(request))fail.accept(failure);});
            }
        });
    }

    void personal(Station dest,boolean allowGuest,Runnable back,String feedback) {
        String address=dest.address();
        FrameLayout root=form(allowGuest?"确认连接":"个人账号登录",address,back);
        if(!BuildConfig.DEBUG)getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        EditText token=text(root,155,"站点口令（未设置可留空）",true,EditorInfo.IME_ACTION_NEXT);
        EditText name=text(root,217,allowGuest?"账号（访客留空）":"个人账号",false,EditorInfo.IME_ACTION_NEXT);
        EditText pass=text(root,279,allowGuest?"密码（访客留空）":"个人密码",true,EditorInfo.IME_ACTION_DONE);
        TextView hint=ui.label(root,feedback.isEmpty()?(dest.origin.isHttps()?"先核对上方站点，电视不会保存登录密码。":
            "HTTP 无加密，仅在可信局域网内使用。"):feedback,224,341,540,38,16,ACCENT,false);
        int page=generation;
        TextView submit=ui.button(root,"连接",224,405,238,48,true,()->{
            if(!current(page))return;
            String person=name.getText().toString().trim(), password=pass.getText().toString();
            if(!allowGuest && person.isEmpty() || person.isEmpty()!=password.isEmpty()) { hint.setText("账号和密码需要同时填写。"); return; }
            Station target=new Station(address,token.getText().toString().trim(),"");
            token.setText(""); name.setText(""); pass.setText("");
            signingIn("正在验证连接",R.drawable.brand,back);
            int request=generation;
            io.execute(()->{
                try {
                    JSONObject status=health(target);
                    if(status.optBoolean("tokenRequired") && target.site.isEmpty())throw new Station.Denied();
                    JSONObject auth=person.isEmpty()?null:target.call("POST","/api/auth/login",
                        new JSONObject().put("username",person).put("password",password));
                    Station authenticated=auth==null?target:new Station(address,target.site,auth.getString("token"));
                    load(request,authenticated,status,true,lastAccount);
                } catch(Exception failure) {
                    runOnUiThread(()->{ if(current(request))personal(dest,allowGuest,back,explain(failure)); });
                }
            });
        });
        ui.button(root,chooser?"返回选人":"更换地址",480,405,256,48,false,back);
        pass.setOnEditorActionListener((v,a,e)->{ dismissKeyboard(pass); focus(submit); return true; });
        focus(submit);
    }
    private static String explain(Exception e) {
        return e instanceof Station.Denied ? "请核对口令、账号和访问权限。" : "无法读取片库，请检查服务地址和网络。";
    }
    private void signingIn(String label,int icon,Runnable back){
        FrameLayout root=screen(back);
        loginKeys.begin(SystemClock.uptimeMillis());
        UserSelect.backdrop(ui,root);
        ImageView image=ui.put(root,new ImageView(this),435,153,90,90);
        image.setBackground(ui.box(0,0,45));
        image.setClipToOutline(true);
        image.setImageResource(icon);
        TextView status=ui.label(root,label,130,258,700,42,24,INK,true);
        status.setGravity(Gravity.CENTER);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        ProgressBar busy=ui.put(root,new ProgressBar(this),466,323,28,28);
        busy.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(ACCENT));
    }
    void loading(String label,Runnable back) {
        FrameLayout root=screen(back);
        ui.label(root,label,130,203,700,48,24,INK,true).setGravity(Gravity.CENTER);
        focus(ui.button(root,"返回",389,284,182,45,false,back));
    }
    void error(String message,Runnable retry,Runnable back) {
        FrameLayout root=screen(back);
        ui.label(root,message,70,182,820,56,21,INK,true).setGravity(Gravity.CENTER);
        focus(ui.button(root,"重试",275,275,192,46,true,retry));
        ui.button(root,station==null?"更换地址":"返回",489,275,192,46,false,back);
    }
    void refresh() { connect(station,true); }
    void confirmLibraryVisibility() {
        if(!directory.mayConfirm)return;
        LibraryView previous=library;
        connect(station,true,true,true,next->next.afterConfirmation(previous));
    }
    void setMemberVisibility(boolean show) {
        if(directory==null||!directory.mayConfirm||directory.adult==show)return;
        if(!show) {
            adultRequested=false;
            posters.release();
            library=null;
        }
        connect(station,show,show,current->new MemberSettings(current).site());
    }
    private void connect(Station target,boolean again) {
        connect(target,again,adultRequested,LibraryView::home);
    }
    void refreshLibrary(OnLibrary action){connect(station,true,adultRequested,action);}
    private void connect(Station target,boolean again,boolean reveal,OnLibrary action) {
        connect(target,again,reveal,false,action);
    }
    private void connect(Station target,boolean again,boolean reveal,boolean localOnly,OnLibrary action) {
        final Directory previous=directory;
        Runnable back=again && library!=null ? library::home : this::switchAccount;
        loading("正在读取本地片库",back);
        int request=generation;
        io.execute(()->{
            try {
                JSONObject status=health(target);
                Directory profile=Directory.fetch(target,reveal,localOnly);
                if(previous!=null&&previous.actor!=profile.actor)throw new Station.Denied();
                loadProfile(request,target,status,false,lastAccount,profile,action);
            }
            catch(Exception failure) {
                runOnUiThread(()->{
                    if(!current(request))return;
                    if(failure instanceof Station.Denied) denied(target);
                    else error(explain(failure),()->connect(target,again,reveal,localOnly,action),back);
                });
            }
        });
    }
    private JSONObject health(Station target) throws Exception {
        JSONObject json=target.json("/health");
        if(!json.optBoolean("ok") || !"aikanduanju".equals(json.optString("service")))
            throw new java.io.IOException("站点不兼容");
        return json;
    }
    interface OnLibrary { void ready(LibraryView current); }
    // Check once at explicit menu / refresh boundaries. No per-card, per-episode or playback probe.
    void refreshPlatforms(OnLibrary action) {
        final Directory before=directory;
        final Station target=station;
        Runnable cancel=library::home;
        loading("正在更新平台",cancel);
        final int request=generation;
        io.execute(()->{
            try {
                Directory next=Directory.fetch(target,before.adult);
                if(before.actor!=next.actor)throw new Station.Denied();
                if(before.sameAs(next)){
                    runOnUiThread(()->{if(current(request))action.ready(library);});
                }else{
                    loadProfile(request,target,health(target),false,lastAccount,next,action);
                }
            }catch(Exception failure){
                runOnUiThread(()->{
                    if(!current(request))return;
                    if(failure instanceof Station.Denied)denied(target);
                    else error("暂时无法确认可用平台",()->refreshPlatforms(action),cancel);
                });
            }
        });
    }
    private void load(int request,Station target,JSONObject status,boolean fresh,String remembered)throws Exception {
        Directory profile=Directory.fetch(target,!fresh && adultRequested);
        loadProfile(request,target,status,fresh,remembered,profile,LibraryView::home);
    }
    private void loadProfile(int request,Station target,JSONObject status,boolean fresh,String remembered,
                             Directory profile,OnLibrary action)throws Exception {
        if(status.optBoolean("accountsRequired") && !target.television)throw new Station.Denied();
        List<Library.Show> content=new ArrayList<>();
        if(profile.local) {
            JSONObject shelf=target.json("/api/offline?view=shelf&compact=1&adult="+(profile.localAdult?"1":"0"));
            JSONArray input=profile.shelf(shelf.getJSONArray("items"));
            if(target.user.isEmpty())for(int i=0;i<input.length();i++){
                JSONObject entry=input.getJSONObject(i);
                entry.remove("resume");
                JSONObject merged=entry.optJSONObject("merged");
                if(merged!=null){ merged.remove("at");merged.remove("pos"); }
            }
            content.addAll(Library.group(input,profile));
        }
        JSONArray history;
        if(target.user.isEmpty())history=vault.history(target);
        else try{
            history=target.json("/api/me/history?limit=100"+(profile.adult?"&adult=1":"")).getJSONArray("items");
        }catch(Directory.Missing legacy){history=new JSONArray();}
        WatchShelf watches=new WatchShelf(profile,content,history);
        if(target.television)watches.hidden=vault.hidden(target.address(),profile,remembered);
        if(fresh||library==null)watches.prepare(target.summary(900));
        JSONObject book=vault.choices();
        RecentChoices recent=new RecentChoices(book,target.address(),profile,remembered,()->vault.saveChoices(reports,book));
        runOnUiThread(()->{
            if(!current(request)){if(fresh)revoke(target);return;}
            Station old=station;
            if(fresh) {
                posters.release();
                if(old!=null && old!=target) revoke(old);
                lastAccount=remembered;
                if(!vault.save(target,remembered,chooser))Toast.makeText(this,"未能保存连接，下次请重新登录",Toast.LENGTH_LONG).show();
            }
            family=status.optBoolean("familyEnabled");
            posters.release();
            directory=profile;
            adultRequested=profile.adult;
            diagnostic.configure(target,family||target.television?null:status.optJSONObject("playMetrics"));
            localHls=status.optBoolean("localHls");
            station=target;
            library=new LibraryView(this,content,watches,recent);
            action.ready(library);
        });
    }
    private void revoke(Station target) {
        target.http.dispatcher().cancelAll();
        if(!target.user.isEmpty())reports.execute(()->{
            try { target.call("POST",target.television?"/api/tv/logout":"/api/auth/logout",new JSONObject()); }catch(Exception ignored){}
        });
    }
    private void clearActor() {
        preview.stop();
        if(library!=null){library.cancelSummary();library.cancelBrowsers();}
        uncover();
        avatarResource=0;
        if(player!=null)player.close(false);
        Station previous=station;
        station=null;
        directory=null;
        adultRequested=false;
        library=null;
        posters.release();
        diagnostic.configure(null,null);
        if(previous!=null)revoke(previous);
    }
    void switchAccount(){
        String address=station==null?"":station.address();
        clearActor();
        if(address.isEmpty())site("",null);
        else accounts(new Station(address,"",""),false);
    }
    void denied(Station origin) {
        if(station!=null && station!=origin)return;
        clearActor();
        Station dest=new Station(origin.address(),"","");
        if(chooser || origin.television)accounts(dest,false);
        else personal(dest,true,()->site(origin.address(),null),"请重新登录并确认观看权限。");
    }
    void settings() {
        new MemberSettings(library).show();
    }
    void changeSite(boolean forget) {
        clearActor();
        if(forget)vault.clear();
        chooser=false;
        lastAccount="";
        site("",null);
    }
    @Override public void onPause() {
        if(library!=null)library.cancelHold();
        preview.stop();
        super.onPause();
    }
    @Override public void onStop() {
        stopped=true;
        leftAt=SystemClock.elapsedRealtime();
        if(player!=null)player.background();
        else if(selector!=null)selector.choose();
        else if((family || chooser) && station!=null && library!=null){
            library.cancelSummary();
            covered=true;
            ui.stage.setAlpha(0f);
            ui.stage.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        }
        posters.release();
        super.onStop();
    }
    @Override public void onStart() {
        super.onStart();
        boolean wake=stopped;
        stopped=false;
        if(!wake)return;
        if(chooser && station!=null && SystemClock.elapsedRealtime()-leftAt>=RELOCK_MS)switchAccount();
        else if(player!=null)player.foreground();
        else if(covered&&station!=null&&library!=null)verifyWake();
        else uncover();
    }
    private void uncover(){
        if(!covered)return;
        covered=false;
        ui.stage.setAlpha(1f);
        ui.stage.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
    }
    // Keep the exact view tree (including a focused field, sheet or scrolled
    // results) behind an opaque screen until this member's rights are rechecked.
    private void verifyWake(){
        final Station origin=station;
        final Directory previous=directory;
        io.execute(()->{
            try{
                Directory check=Directory.fetch(origin,previous.localAdult,previous.localAdult&&!previous.adult);
                runOnUiThread(()->{
                    if(!covered||stopped||station!=origin||directory!=previous||isDestroyed())return;
                    if(!previous.sameAs(check)){
                        if(previous.actor!=check.actor){denied(origin);return;}
                        connect(origin,false);
                    }else if(library!=null)library.resumeShelf();
                    uncover();
                });
            }catch(Exception failure){
                runOnUiThread(()->{
                    if(!covered||stopped||station!=origin||isDestroyed())return;
                    if(failure instanceof Station.Denied)denied(origin);
                    else{
                        error("暂时无法确认账号，请检查连接",()->connect(origin,false),this::switchAccount);
                        uncover();
                    }
                });
            }
        });
    }
    @Override public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if(level>=TRIM_MEMORY_RUNNING_LOW)posters.release();
    }
    @Override public void onDestroy() {
        if(sounds!=null){sounds.release();sounds=null;}
        preview.stop();
        if(player!=null)player.close(false);
        if(chooser && station!=null)revoke(station);
        posters.stop(); diagnostic.close();
        io.shutdownNow();
        reports.shutdown();
        pulses.shutdown();
        super.onDestroy();
    }
}
