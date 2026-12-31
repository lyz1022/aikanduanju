package cn.aikanduanju.tv;

import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.util.Log;
import android.view.*;
import android.widget.*;
import androidx.media3.common.*;
import androidx.media3.common.util.UnstableApi;
import androidx.annotation.OptIn;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import androidx.media3.exoplayer.*;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import java.util.*;
import org.json.JSONObject;

import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

@OptIn(markerClass=UnstableApi.class)
final class TvPlayer {
    interface Exit { void returnTo(Library.Season season, Library.Detail detail,int index); }
    private static final int FULL=0, CONTROLS=1, QUALITY=2, ASPECT=3, EPISODES=4, ERROR=5, SETTINGS=6, SPEED=7, SEASONS=8, RANGE=9, END=10, SIMILAR=11;
    private static final int TIMER=12, REST=13, MEDIA=14;
    private static final int PAGE=30, LEFT=PlayerMenus.LEFT, RAIL=960-LEFT, RAIL_X=PlayerMenus.RAIL_X;
    private static final String[] ASPECTS={"自适应","铺满屏幕","拉伸平铺","原始尺寸","16:9","9:16","4:3"};
    private static final float[] SPEEDS={.75f,1f,1.25f,1.5f,2f,3f};
    // Session preferences never retain a token, account, or Activity.
    private static class Prefs {
        int speed=1;
        boolean autoplay=true;
        final int[] defaults={0,0};
        final Map<String,Integer> modes=new HashMap<>();
        final Map<String,Float> zoom=new HashMap<>();
    }
    private static final Map<Station,Prefs> sessions=new WeakHashMap<>();
    private final Prefs prefs;
    private int naturalWidth, naturalHeight, pickFirst, tools, requestSeason;
    private final PlayerMenus menus=new PlayerMenus();
    private final Map<String,String> seasonCounts=new HashMap<>();
    private String ending;
    private final LibraryView host;
    private final SleepTimer sleep=new SleepTimer();
    private final List<Library.VisitHistory> additionalVisits=new ArrayList<>();
    private TextView timerValue;
    private int timerSlot,mediaSlot;
    private PlayerMedia media;
    private String videoDecoder;
    private boolean loadingSeason;
    private View currentProgress;
    private TextView settingsHint;
    private PlayerFeedback feedback;
    private SeekWindow seekWindow;
    private int speedSlot, qualitySlot, aspectSlot, autoSlot, episodesSlot, settingsSlot;
    private int previousQuality,previousVariant;
    private boolean changingQuality, restoringQuality, retryQuality, wasPlaying;
    private long qualityPosition;
    private Library.Season browseSeason;
    private Library.Detail browseData;
    private EpisodePages.Grid grid;
    private EpisodePages.Memory pageFocus;
    private Remote.PageMemory seasonWindow,rangeWindow;
    private Library.Season confirmedSeason;
    private Library.Detail confirmedData;
    private int confirmedIndex;
    private String digits="";
    private TextView status,playIcon,nowPlaying;
    private FrameLayout viewport;
    private final MainActivity a;
    private final Ui ui;
    private final Station origin;
    private final Map<String,Library.Season> localSeasons;
    private final boolean primary;
    private final Library.Show show;
    private Library.Season season;
    private Library.Detail data;
    private final Set<SeasonCatalog.Read> seasonReads=new HashSet<>();
    private SeasonCatalog.Read openingSeason;
    private final Map<Library.Detail,Library.Detail> supplements=new IdentityHashMap<>();
    // A directory retry can add a remote copy for the currently playing local
    // episode. Keep its active file and progress session until the next start.
    private Library.Episode playingEpisode;
    private final Exit exit;
    private final Map<String,Long> temporaryPositions=new HashMap<>(), knownDurations=new HashMap<>();
    private final PlayerSeek scrub = new PlayerSeek();
    private ExoPlayer exo;
    private Progress progress;
    private Viewing viewing;
    private boolean locked;
    private int index, quality, side, aspect, pane, focus, pick;
    private boolean autoplay, closed, playingBeforeStop, firstFrame, failed;
    private long savedPosition, startedAt, reportedAt, stall;
    private long loadId;
    private boolean loading;
    private Directory.Video ticket;
    private int variant, preferredHeight, originalSide;
    private String preferredVariant="";
    private String interruptedRoute;
    private float videoAspect;
    private boolean seeking, metricPending, nextEpisode, interrupted, active;
    private FrameLayout root, panel;
    private SurfaceView surface;
    private TextView notice, time;
    private View bar, played;
    private final List<TextView> choices=new ArrayList<>();

    TvPlayer(MainActivity a,Map<String,Library.Season> localSeasons,Library.Show show,
             Library.Season season,Library.Detail data,int index,boolean primary,Exit exit,LibraryView host) {
        this.host=host;
        this.a=a; ui=a.ui; this.show=show; this.season=season; this.data=data; this.index=index;
        playingEpisode=data.episodes.get(index);
        this.localSeasons=localSeasons;this.primary=primary;
        this.exit=exit; origin=a.station;
        if(!sessions.containsKey(origin))sessions.put(origin,new Prefs());
        prefs=sessions.get(origin); if(prefs.modes.containsKey(show.key))aspect=prefs.modes.get(show.key); autoplay=prefs.autoplay;
        confirmedSeason=season; confirmedData=data; confirmedIndex=index;
        loadViewing();
    }
    private void loadViewing(){
        Directory policy=a.directory;
        viewing=origin.television&&policy.viewing?new Viewing(new Viewing.Ui(){
            public long now(){return TvPlayer.now();}
            public void post(Runnable task,long delay){a.main.postDelayed(task,delay);}
            public void cancel(Runnable task){a.main.removeCallbacks(task);}
            public void stop(String reason){limit(reason);}
            public void denied(){if(!closed&&a.station==origin)a.denied(origin);}
        },a.pulses,b->origin.call("POST",Viewing.PATH,b),policy.limited,
            season.source,season.id,season.title,season.mature):null;
    }
    private static long now(){ return SystemClock.elapsedRealtime(); }
    private static void trace(String event){ if(BuildConfig.DEBUG)Log.i("AikanTv",event); }
    private Library.Episode current(){return playingEpisode;}
    boolean uses(Library.Season target,Library.Detail initial){
        return !closed&&!locked&&target==season&&initial==data;
    }
    void supplement(Library.Season target,Library.Detail initial,Library.Detail result){
        if(!initial.supplementing||closed||locked)return;
        if(!uses(target,initial)&&(browseSeason!=target||browseData!=initial||!drawer()))return;
        supplements.put(initial,result);
        applySupplement();
    }
    // Only change the directory. The active stream, time, progress writer,
    // viewing session and handoff to a new decoder belong to the actual start.
    private void applySupplement(){
        if(supplements.isEmpty()||closed||locked||failed||loadingSeason||exo==null
                ||a.stopped||a.station!=origin||a.directory!=host.account||a.player!=this
                ||!firstFrame||changing()||loading||scrub.pending())return;
        if(pane!=FULL&&pane!=CONTROLS&&pane!=EPISODES&&pane!=END)return;
        boolean browsing=pane==EPISODES&&browseData!=data;
        Library.Detail previous=browsing?browseData:data;
        Library.Detail fresh=supplements.remove(previous);
        if(fresh==null)return;
        if(browsing&&fresh.episodes.isEmpty()){
            // Conflicting IDs can remove every entry in another season.
            // Keep the current video and return to its valid picker.
            openPicker();
            note("本季信息已变化，请重新选择",1800);
            return;
        }
        int matched=PlayerMenus.playingIndex(fresh,current());
        if(!browsing&&matched<0){
            // A changed ID/number pair cannot inherit this playback session.
            close(true);
            return;
        }
        int selected=pane==EPISODES?PlayerMenus.playingIndex(fresh,browseData.episodes.get(pick)):-1;
        boolean tool=pane==EPISODES&&focus<tools;
        int offset=pane==CONTROLS?focus-choices.indexOf(playIcon):0;
        boolean settings=pane==CONTROLS&&focus==settingsSlot;
        boolean actions=pane==CONTROLS&&focus<episodesSlot;
        CharSequence endChoice=pane==END&&!choices.isEmpty()?choices.get(focus).getText():null;
        SeasonCatalog.carryProgress(previous,fresh);
        fresh.apply(browsing?browseSeason:season,origin.user.isEmpty());
        if(!browsing){
            invalidateNext();
            data=confirmedData=fresh;
            index=confirmedIndex=matched;
        }
        addRelated(fresh);
        if(pane==EPISODES){
            enterSeason(browseSeason,fresh);
            picker(selected>=0?selected:browsing?0:index);
            if(tool)choose(pickerTool());
        }else if(pane==CONTROLS){
            controls(settings);
            if(actions)choose(choices.indexOf(playIcon)+offset);
        }else if(pane==END){
            endPanel(PlayerMenus.Entry.DEFAULT);
            for(int n=0;n<choices.size();n++)if(choices.get(n).getText().equals(endChoice)){choose(n);break;}
        }
        trace("directory updated n="+current().number+" index="+index+" count="+fresh.numbered);
    }
    private static String positionKey(Library.Season s,Library.Episode ep){return s.key()+"\n"+ep.id;}
    private boolean changing(){return changingQuality||restoringQuality;}
    private void invalidateNext(){if(upcoming!=null){upcoming.cancel();upcoming=null;}}
    private NextEpisode upcoming;
    private volatile NextEpisode transferring;
    private Station resolving;
    private final EpisodeSlide turn=new EpisodeSlide();
    private boolean warmedTicket,stageTurn;
    private long observedAt,lastPosition;
    private void clearTransfer(){
        NextEpisode prior=transferring;
        transferring=null;
        if(prior!=null)prior.cancel();
    }
    private void cancelWait(){
        loadId++;
        if(resolving!=null){resolving.cancel();resolving=null;}
        a.main.removeCallbacks(firstFrameTimeout);
        a.main.removeCallbacks(slow);
        stall=observedAt=0;
    }
    private void beginWait(){
        cancelWait();
        startedAt=now();
        a.main.postDelayed(slow,2000);
        a.main.postDelayed(firstFrameTimeout,12000);
    }
    private void primeNext(){
        // The media clock can reach the boundary one tick before the end callback.
        if(upcoming!=null&&firstFrame&&exo.getPlayWhenReady()&&exo.getDuration()>0&&
                exo.getCurrentPosition()>=exo.getDuration()&&!failed&&!drawer()&&!scrub.pending())return;
        if(!autoNextAllowed()||!NextEpisode.inWindow(exo.getDuration(),exo.getCurrentPosition(),SPEEDS[prefs.speed])){
            invalidateNext();return;
        }
        Library.Episode target=data.episodes.get(data.next(index));
        if(upcoming!=null){
            if(upcoming.matches(origin,a.directory,season,target,now()))return;
            invalidateNext();
        }
        if(!NextEpisode.eligible(a.directory,season,target))return;
        upcoming=new NextEpisode(origin,a.directory,season,target,now(),preferredHeight==0&&target.resume()==0);
        upcoming.start(a.io);
        trace("preload started n="+target.number);
    }
    private void finishAnimation(){
        stageTurn=false;
        turn.finish();
    }
    private boolean busy(){return loading||changing()||!firstFrame&&!failed&&!ended();}
    private PlayerMenus.Playback playback(){
        boolean ready=firstFrame&&!loading&&!changing()&&exo!=null&&exo.getPlaybackState()==Player.STATE_READY;
        return PlayerMenus.playback(failed,ended(),ready,exo!=null&&exo.getPlayWhenReady());
    }
    private void syncPause(){
        feedback.paused(pane==FULL&&!closed&&!locked&&!a.stopped&&!scrub.pending()
            &&playback()==PlayerMenus.Playback.PAUSED);
    }

    void open() {
        root=a.screen(this::back);
        root.setBackgroundColor(Color.BLACK);
        root.setFocusable(true);
        surface=new SurfaceView(a);
        viewport=ui.put(root,new FrameLayout(a),0,0,960,540);
        viewport.addView(surface,new FrameLayout.LayoutParams(-1,-1,Gravity.CENTER));
        viewport.setOnClickListener(v->{
            if(locked||busy()||failed||scrub.pending()||pane==REST)return;
            if(pane==FULL){controls(false);choose(choices.indexOf(playIcon));}
            else back();
        });
        panel=ui.layer(0);
        // Keep playback feedback in an overlay above the SurfaceView layer even with the bar hidden.
        FrameLayout feedbackLayer=ui.layer(Color.TRANSPARENT);
        feedback=ui.put(feedbackLayer,new PlayerFeedback(a),0,0,960,540);
        notice=ui.label(feedbackLayer,"",294,53,372,39,17,INK,true);
        notice.setBackground(ui.box(0xd620232b,0,9));
        notice.setGravity(Gravity.CENTER);
        notice.setVisibility(View.INVISIBLE);
        create();
        begin(season,data,index,primary&&data.fromStart(season,index));
        a.main.post(tick);
    }

    // A decoder can signal isPlaying before video is visible. Never issue a viewing
    // pulse, start a progress session or replace the previous cursor for that interval.
    private void running(boolean playing){
        if(viewing!=null)viewing.running(playing);
        if(locked)return;
        progress.running(playing,now());
        root.setKeepScreenOn(playing);
        if(playing){
            active=true;
            if(pane==CONTROLS)arm();
            updateTime();
        }
    }

    private void create() {
        DefaultLoadControl buffer = new DefaultLoadControl.Builder()
            .setBufferDurationsMs(4500,16000,800,1800)
            .setTargetBufferBytes(12*1024*1024).setPrioritizeTimeOverSizeThresholds(false).build();
        // No generic URI resolver. Both playlist requests and media chunks use the one authenticated origin.
        ExoPlayer engine = new ExoPlayer.Builder(a)
            .setLoadControl(buffer)
            .setAudioAttributes(AudioAttributes.DEFAULT, true)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(new OkHttpDataSource.Factory(
                origin.playback(message->a.main.post(()->rejected(message))).newBuilder().addInterceptor(chain->{
                    NextEpisode next=transferring;
                    if(next!=null){
                        okhttp3.Response prepared=next.take(chain,()->trace("preload hit=media"));
                        if(prepared!=null)return prepared;
                    }
                    return chain.proceed(chain.request());
                }).build())))
            .build();
        exo=engine;
        engine.setVideoSurfaceView(surface);
        engine.setPlaybackSpeed(SPEEDS[prefs.speed]);
        engine.addListener(new Player.Listener() {
            @Override public void onIsPlayingChanged(boolean playing) {
                if(exo!=engine || closed || locked || progress==null)return;
                running(playing&&firstFrame&&!failed&&!loading);
            }
            @Override public void onPlayWhenReadyChanged(boolean play,int reason) {
                if(exo!=engine || closed || locked)return;
                if(!play) {
                    invalidateNext();
                    observedAt=0;
                    if(firstFrame&&stall!=0){cancelWait();hideNote();}
                    active=false;
                    stall=0;
                    metricPending=false;
                    if(!scrub.pending())save(false,false);
                }
                if(pane==CONTROLS)updatePlayIcon();
                if(status!=null)updateTime();
                syncPause();
            }
            @Override public void onVideoSizeChanged(VideoSize v) {
                if(exo!=engine || closed || v.width<1 || v.height<1)return;
                naturalWidth=Math.round(v.width*v.pixelWidthHeightRatio);
                naturalHeight=v.height;
                videoAspect=v.width*v.pixelWidthHeightRatio/v.height;
                if(online()&&"原画".equals(ticket.options.get(variant).label))originalSide=Math.min(v.width,v.height);
                if(!prefs.modes.containsKey(show.key))aspect=prefs.defaults[direction()];
                resize();
            }
            @Override public void onRenderedFirstFrame() {
                if(exo!=engine || closed || locked || firstFrame || loading || failed || pane==REST)return;
                cancelWait();
                boolean consumed=transferring!=null&&transferring.consumed();
                clearTransfer();
                firstFrame=true;
                // The active original track supersedes stale catalogue dimensions.
                // A scaled copy must never replace the known size of the original.
                Format track=engine.getVideoFormat();
                if(!online()&&quality==0&&track!=null&&track.width>0&&track.height>0)
                    side=Math.min(track.width,track.height);
                turn.reveal(now()-startedAt,pane==FULL&&!a.stopped,consumed);
                confirmedSeason=season; confirmedData=data; confirmedIndex=index;
                applySupplement();
                if(closed||exo!=engine)return;
                if(engine.isPlaying())running(true);
                if(locked)return;
                long elapsed=now()-startedAt;
                trace("first ms="+elapsed+" quality="+quality+" n="+current().number+" gain="+engine.getVolume());
                if(metricPending && !a.stopped && engine.getPlayWhenReady() && !scrub.pending() && elapsed>0) {
                    metric(nextEpisode?"next":"frame",elapsed,null);
                    if(interrupted)a.diagnostic.sample(origin,season.source,interruptedRoute,"recovered",0,null);
                }
                metricPending=interrupted=false;
                if(!scrub.pending())hideNote();
                if(changingQuality||retryQuality)rememberQuality();
                retryQuality=false;
                if(changing()) {
                    boolean restored=restoringQuality;
                    changingQuality=restoringQuality=false;
                    settings(QUALITY);
                    if(restored)note("已恢复先前画质",1600);
                }else if(ending!=null&&pane==FULL)endPanel(PlayerMenus.Entry.DEFAULT);
                syncPause();
            }
            @Override public void onPlaybackStateChanged(int state) {
                if(exo!=engine || closed || locked || pane==REST||loading||failed)return;
                syncPause();
                // A late end event can race the pause at the start of a scrub.
                // Leave final positioning to the matching release or cancel.
                if(state==Player.STATE_ENDED&&scrub.pending())return;
                if(state==Player.STATE_ENDED&&!firstFrame&&!loading&&!failed){
                    firstFrameTimeout.run();
                    return;
                }
                if(state==Player.STATE_ENDED&&ending==null&&!loading&&!failed){
                    if(viewing!=null)viewing.running(false);
                    if(locked)return;
                    save(true,false);
                    int next=data.next(index);
                    boolean stop=!seeking&&!scrub.pending()&&sleep.naturalEnd(now());
                    if(stop)a.main.removeCallbacks(sleepAlarm);
                    boolean play=engine.getPlayWhenReady()&&!a.stopped&&!scrub.pending()&&!seeking;
                    if(EndActions.autoplay(autoplay,next,play,drawer(),stop))begin(season,data,next,data.fromStart(season,next));
                    else {
                        invalidateNext();
                        ending=PlayerMenus.ending(barrier(true),autoplay);
                        engine.pause();
                        if(pane==TIMER)timerMenu(focus);
                        if(drawer())note("本集已结束",1800);else endPanel(PlayerMenus.Entry.DEFAULT);
                    }
                }
                if(state==Player.STATE_BUFFERING && firstFrame && engine.getPlayWhenReady() && !scrub.pending() && stall==0){
                    invalidateNext();
                    watchStall(now());
                }
                if(state==Player.STATE_READY)seeking=false;
                if(state==Player.STATE_READY && stall!=0) {
                    long ms=now()-stall;
                    if(ms>0 && !a.stopped && !scrub.pending() && engine.getPlayWhenReady())metric("stall",ms,null);
                    trace("buffer ms="+ms);
                    cancelWait();
                    if(!scrub.pending())hideNote();
                }
            }
            @Override public void onPlayerError(PlaybackException error) {
                if(exo!=engine || closed || locked||failed||loading)return;
                clearTransfer();invalidateNext();
                trace("error code="+error.errorCode);
                for(Throwable e=error;e!=null;e=e.getCause()) {
                    if(e instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException response &&
                        (response.responseCode==401 || response.responseCode==403)){
                        String message=response.responseCode==403?Station.limitMessage(response.responseBody):null;
                        a.main.post(()->rejected(message));
                        return;
                    }
                }
                if(pane==REST)return;
                if(!interrupted && !scrub.pending() && !a.stopped) {
                    interrupted=true;
                    interruptedRoute=route();
                    int code=error.errorCode;
                    String reason=(code==PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
                        code==PlaybackException.ERROR_CODE_TIMEOUT)?"timeout":
                        code>=2000 && code<3000?"network":code>=3000 && code<4000?"format":
                        code>=4000 && code<6000?"decode":"other";
                    metric("failure",0,reason);
                }
                if(warmedTicket&&!firstFrame&&!changing()){
                    warmedTicket=false;
                    resolve(engine.getPlayWhenReady(),true);
                    return;
                }
                if(changingQuality){ restoreQuality();return; }
                restoringQuality=retryQuality=false;
                if(firstFrame)savedPosition=Math.max(0,engine.getCurrentPosition());
                save(false,false);
                failed=true;
                hideNote();
                failure();
            }
        });
        engine.addAnalyticsListener(new AnalyticsListener() {
            @Override public void onVideoDecoderInitialized(EventTime t,String codec,long at,long elapsed) {
                if(exo==engine)videoDecoder=codec;
                trace("decoder name="+codec);
            }
            @Override public void onVideoDecoderReleased(EventTime t,String codec) {
                if(exo==engine&&codec.equals(videoDecoder))videoDecoder=null;
            }
            @Override public void onAudioDecoderInitialized(EventTime t,String codec,long at,long elapsed) {
                trace("audio name="+codec);
            }
        });
        trace("player open");
    }

    private String route(){return online()?"proxy":quality>0?"transcode":"local";}
    private void metric(String kind,long ms,String reason) {
        a.diagnostic.sample(origin,season.source,route(),kind,ms,reason);
    }
    private boolean online(){return ticket!=null && !ticket.local;}
    private String path(){return ticket==null?current().file:ticket.options.get(variant).path;}
    private String qualityLabel(){return online()?ticket.options.get(variant).label:quality>0?quality+"P":"原画";}
    private String qualityValue(){
        return PlayerMenus.sourceLabel(qualityLabel(),online()?originalSide:side);
    }
    private void watchStall(long since){
        stall=since;
        long elapsed=now()-since;
        a.main.postDelayed(slow,Math.max(0,2000-elapsed));
        a.main.postDelayed(firstFrameTimeout,Math.max(0,12000-elapsed));
    }
    private void watchPosition(){
        if(!firstFrame||failed||scrub.pending()||ended()||!exo.getPlayWhenReady()||pane==REST){
            observedAt=0;return;
        }
        if(exo.getPlaybackState()==Player.STATE_BUFFERING){
            if(stall==0)watchStall(now());
            return;
        }
        if(!exo.isPlaying()){observedAt=0;return;}
        long pos=exo.getCurrentPosition();
        if(observedAt==0||pos!=lastPosition){
            if(stall!=0){cancelWait();hideNote();}
            lastPosition=pos;observedAt=now();
        }else if(stall==0)watchStall(observedAt);
    }
    private final Runnable slow=()->{
        if(!closed&&!failed&&pane!=REST&&(!firstFrame||stall!=0)&&!scrub.pending())note("正在缓冲",0);
    };
    private final Runnable firstFrameTimeout=new Runnable(){
        @Override public void run(){
            if(closed||locked||failed||exo==null||pane==REST||firstFrame&&stall==0)return;
            if(firstFrame&&(!exo.getPlayWhenReady()||scrub.pending())){cancelWait();return;}
            trace("timeout phase="+(loading?"ticket":firstFrame?"stall":"first"));
            if(firstFrame){
                savedPosition=Math.max(0,exo.getCurrentPosition());
                running(false);
                if(locked||closed||exo==null)return;
                save(false,false);
            }
            cancelWait();
            if(changingQuality){restoreQuality();return;}
            restoringQuality=retryQuality=false;
            failed=true;
            loading=false;
            firstFrame=false;
            exo.stop();
            if(locked||exo==null)return;
            hideNote();
            failure();
        }
    };
    private final Runnable hide=()->{if(!closed&&pane==CONTROLS&&exo!=null)full();};
    private final Runnable clearNote=()->notice.setVisibility(View.INVISIBLE);
    private final Runnable tick=new Runnable(){
        @Override public void run(){
            if(closed||exo==null)return;
            applySupplement();
            if(closed||exo==null)return;
            if(exo.isPlaying() && !scrub.pending() && now()-reportedAt>12000)save(false,true);
            if(pane!=FULL)updateTime();
            if(timerValue!=null)updateTimerLabel();
            if(sleep.due(now()))stopForTimer();
            if(closed||locked||exo==null)return;
            watchPosition();
            primeNext();
            a.main.postDelayed(this,pane==FULL?1000:400);
        }
    };
    // Preparing a neighbour is optional. A natural end always rechecks the timer.
    private boolean autoNextAllowed(){
        if(closed||locked||failed||a.stopped||exo==null||!firstFrame||!exo.isPlaying()
                ||scrub.pending()||seeking||a.station!=origin||a.directory!=host.account
                ||viewing!=null&&viewing.blocked())return false;
        long left=exo.getDuration()-exo.getCurrentPosition();
        return left>0&&EndActions.autoplay(autoplay,data.next(index),true,drawer(),
            sleep.blocksNext(now(),(long)Math.ceil(left/(double)SPEEDS[prefs.speed])));
    }
    private void note(String text,long duration) {
        if(feedback!=null)feedback.clear();
        syncPause();
        hideNote();
        notice.setText(text);
        notice.setVisibility(View.VISIBLE);
        if(duration>0)a.main.postDelayed(clearNote,duration);
    }
    private void hideNote(){
        a.main.removeCallbacks(clearNote);
        notice.setVisibility(View.INVISIBLE);
    }
    private void save(boolean ended,boolean active) {
        if(exo==null||progress==null||!firstFrame)return;
        reportedAt=now();
        long duration=exo.getDuration();
        progress.save(reportedAt,ended?duration:exo.getCurrentPosition(),duration,ended,active);
        if(current()!=data.episodes.get(index))data.episodes.get(index).takeProgress(current());
    }

    private void begin(int next) { begin(season,data,next,false); }
    private void begin(Library.Season target,Library.Detail detail,int next,boolean fromStart) {
        if(exo==null || locked || next<0 || next>=detail.episodes.size())return;
        finishAnimation();
        boolean switchEpisode=progress!=null&&firstFrame&&!failed&&(target!=season||next!=index);
        boolean adjacent=target==season&&data==detail&&data.next(index)==next;
        NextEpisode prepared=upcoming;
        upcoming=null;
        clearTransfer();
        if(prepared!=null){
            if(adjacent&&a.station==origin&&prepared.matches(origin,a.directory,target,detail.episodes.get(next),now()))
                transferring=prepared;
            else prepared.cancel();
        }
        warmedTicket=false;
        beginWait();
        if(viewing!=null)viewing.running(false);
        if(locked)return;
        boolean replay=ended()&&target==season&&next==index;
        if(progress!=null&&firstFrame){
            String key=positionKey(season,current());
            long pos=exo.getCurrentPosition(),length=exo.getDuration();
            if(length>0)knownDurations.put(key,length);
            if(ended()||length>0&&pos>=length*.95)temporaryPositions.put(key,0L);
            else if(pos>0)temporaryPositions.put(key,pos);
            progress.running(false,now());
            save(false,false);
        }
        nextEpisode=progress!=null && (target!=season||next!=index);
        firstFrame=false;
        changingQuality=restoringQuality=retryQuality=false;
        ending=null;
        if(target!=season){
            if(viewing!=null)viewing.close();
            season=target;loadViewing();
        }
        data=detail;
        if(viewing!=null)viewing.episode();
        if(locked)return;
        quality=0;
        interrupted=false;
        index=next;
        playingEpisode=data.episodes.get(index);
        Long transientPosition=temporaryPositions.get(positionKey(season,current()));
        savedPosition=PlayerMenus.startPosition(current(),transientPosition,replay||fromStart);
        progress=new Progress(a.reports,a.vault,origin,season,current(),index,
            reason->a.runOnUiThread(()->rejected(reason)));
        Directory.Video warm=transferring==null?null:transferring.ticket();
        if(transferring!=null&&(!transferring.ready()||savedPosition!=0))clearTransfer();
        // Even a primed response must pass the identity probe in NextEpisode.take.
        stageTurn=switchEpisode&&EpisodeSlide.supported(a);
        if(nextEpisode&&warm==null&&transferring==null)trace("preload miss");
        if(warm!=null){
            warmedTicket=true;
            trace("preload hit=ticket");
            ready(warm,true);
        }else if(current().online)resolve(true,true);
        else ready(null,true);
    }
    private void resolve(boolean play){resolve(play,false);}
    private void resolve(boolean play,boolean continuing) {
        if(!continuing)beginWait();
        if(locked||closed||exo==null)return;
        Station requestSite=origin.playbackTicket();
        resolving=requestSite;
        long request=++loadId;
        Directory access=a.directory;
        Library.Season sourceSeason=season;
        Library.Episode ep=current();
        loading=true;
        failed=false;
        firstFrame=false;
        exo.pause();
        ticket=null;
        full();
        if(!continuing||!nextEpisode)hideNote();
        a.io.execute(()->{
            try {
                Directory.Video video=access.play(requestSite,sourceSeason,ep);
                a.runOnUiThread(()->{
                    if(closed||exo==null||request!=loadId||a.station!=origin||a.directory!=access||ep!=current())return;
                    resolving=null;
                    ready(video,play);
                });
            }catch(Exception e){
                a.runOnUiThread(()->{
                    if(closed||exo==null||request!=loadId||a.station!=origin||a.directory!=access)return;
                    loading=false;
                    if(e instanceof Station.Limit){limit(e.getMessage());return;}
                    if(e instanceof Station.Denied){a.denied(origin);return;}
                    failed=true;
                    hideNote();
                    failure();
                });
            }
        });
    }
    private void ready(Directory.Video video,boolean play) {
        loading=false;
        ticket=video; variant=0;
        progress.local=!online();
        side=video==null?current().side:video.side;
        originalSide=side;
        if(online())variant=ticket.matchVariant(preferredVariant);
        quality=!online() && a.localHls && side>preferredHeight?preferredHeight:0;
        prepare(savedPosition,play,true);
        if (!online() && a.localHls && side<=0) {
            Library.Episode ep=current();
            String file=path();
            a.io.execute(()->{
                try {
                    JSONObject info=origin.json(file+"/hls/info");
                    int resolution=Math.min(info.optInt("width"),info.optInt("height"));
                    a.runOnUiThread(()->{
                        if(!closed && current()==ep && side==0 && resolution>0) {
                            side=resolution;
                            if(pane==QUALITY)quality();
                            else if(pane==SETTINGS)settings(focus==mediaSlot?MEDIA:focus==timerSlot?TIMER:focus==aspectSlot?ASPECT:focus==autoSlot?SETTINGS:SPEED);
                        }
                    });
                }catch(Exception unavailable) { /* Keep original-only when the dimensions cannot be verified. */ }
            });
        }
    }
    private void prepare(long offset,boolean play){prepare(offset,play,false);}
    private void prepare(long offset,boolean play,boolean continuing) {
        if(exo==null)return;
        if(!continuing){
            invalidateNext();clearTransfer();warmedTicket=false;finishAnimation();
            beginWait();
        }
        closeSeekWindow();scrub.cancel();
        savedPosition=offset;
        firstFrame=false; failed=false;
        active=seeking=false;
        metricPending=play;
        stall=0;
        reportedAt=now();
        if(sleep.due(reportedAt)&&ending==null){stopForTimer();return;}
        if(!changing())full();
        if(changing())note(restoringQuality?"正在恢复先前画质":"正在切换画质",0);
        else if(now()-startedAt<2000)hideNote();
        String path=path()+(quality>0?"/hls/"+quality+"/index.m3u8":"");
        MediaItem.Builder item=new MediaItem.Builder().setUri(origin.address()+path);
        if(playlist())item.setMimeType(MimeTypes.APPLICATION_M3U8);
        exo.setMediaItem(item.build(),Math.max(0,offset));
        if(stageTurn){
            stageTurn=false;
            SurfaceView output=turn.stage(viewport,surface);
            if(output!=surface){
                surface=output;
                exo.setVideoSurfaceView(output);
            }
        }
        exo.setPlaybackSpeed(SPEEDS[prefs.speed]);
        exo.prepare();
        exo.setPlayWhenReady(play);
    }


    private int direction(){return videoAspect>0&&videoAspect<1?1:0;}
    private float zoom(){Float z=prefs.zoom.get(show.key);return z==null?1f:z;}
    private boolean playlist(){return quality>0 || online() && ticket.options.get(variant).hls;}
    private boolean drawer(){return pane==SETTINGS||pane==SPEED||pane==QUALITY||pane==ASPECT||pane==EPISODES||pane==SEASONS||pane==RANGE||pane==SIMILAR||pane==TIMER||pane==MEDIA;}
    private boolean hasEpisodes(){return show.seasons.size()>1||data.episodes.size()>1||data.partial;}
    private int previous(){return index>0&&data.next(index-1)==index?index-1:-1;}
    private String barrier(boolean finished){
        if(data.partial&&data.next(index)<0)return finished?"本集已播完":"";
        int n=current().number;
        int following=index+1<data.episodes.size()?data.episodes.get(index+1).number:0;
        return PlayerMenus.barrier(n,following,season.knownTotal(),season.waiting,data.orderPending,
            data.ambiguous.contains(n)||data.ambiguous.contains(n+1),finished);
    }
    private String speedText(){return SPEEDS[prefs.speed]+"×";}
    private String resolution(){return side>0?side+"P":"原画";}
    private String title(){
        String title=show.titleFor(season);
        boolean labelled=season.seasonKnown&&title.replace(" ","").endsWith("第"+season.number+"季");
        return title+"   "+(labelled?current().displayName():PlayerMenus.episodeLabel(season,current()));
    }
    private PlayerMenus.Area area(){
        if(drawer())return PlayerMenus.Area.DRAWER;
        if(pane==END||pane==ERROR)return PlayerMenus.Area.END;
        return PlayerMenus.Area.FULL;
    }
    private void resize() {
        if(closed)return;
        PlayerMenus.Frame frame=new PlayerMenus.Frame(area(),ui.u(960),ui.u(540));
        FrameLayout.LayoutParams box=(FrameLayout.LayoutParams)viewport.getLayoutParams();
        if(box.width!=frame.width||box.height!=frame.height||box.leftMargin!=ui.dx+frame.left||box.topMargin!=ui.dy+frame.top){
            box.width=frame.width;box.height=frame.height;
            box.leftMargin=ui.dx+frame.left;box.topMargin=ui.dy+frame.top;
            viewport.setLayoutParams(box);
            FrameLayout.LayoutParams toast=(FrameLayout.LayoutParams)notice.getLayoutParams();
            toast.leftMargin=box.leftMargin+(frame.width-toast.width)/2;
            notice.setLayoutParams(toast);
        }
        if(videoAspect<=0)return;
        int[] size=frame.surface(videoAspect,naturalWidth,naturalHeight,aspect,zoom());
        ViewGroup.LayoutParams video=surface.getLayoutParams();
        if(video.width!=size[0]||video.height!=size[1]){
            video.width=size[0];video.height=size[1];
            surface.setLayoutParams(video);
        }
    }
    private void reset(int target){
        cancelOpeningSeason();
        if(target!=FULL){
            finishAnimation();
            if(scrub.pending()){closeSeekWindow();scrub.cancel();}
        }
        PlayerMenus.Area previous=area();
        pane=target;
        feedback.clear();
        loadingSeason=false;
        if(drawer())invalidateNext();
        timerValue=null;
        media=null;
        requestSeason++;
        a.main.removeCallbacks(hide);
        panel.removeAllViews();
        choices.clear();time=status=playIcon=settingsHint=nowPlaying=null;currentProgress=null;
        if(previous!=area())resize();
        if(pane==FULL){panel.setVisibility(View.INVISIBLE);Ui.focus(root);syncPause();return;}
        panel.setVisibility(View.VISIBLE);
        if(drawer()){
            View rail=ui.put(panel,new View(a),LEFT,0,RAIL,540);
            rail.setBackground(ui.drawerSurface());
            timing(true);
        }else if(pane==REST){
            ui.put(panel,new View(a),0,0,960,540).setBackgroundColor(Ui.SCRIM);
            ui.put(panel,new View(a),279,177,402,186).setBackground(ui.dialogSurface());
        }else if(pane==CONTROLS){
            int y=PlayerFeedback.SHADE_TOP;
            ui.put(panel,new View(a),0,y,960,540-y).setBackground(PlayerFeedback.bottomShade());
            timing(false);
        }else{
            int y=PlayerMenus.END_TOP;
            ui.put(panel,new View(a),0,y,960,540-y).setBackground(new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,new int[]{0xff111319,0xff07070a,0xff060609}));
            if(!locked)ui.label(panel,title(),54,344,854,40,18,INK,true);
        }
    }
    private void timing(boolean small){
        int edge=52, width=small?LEFT:960, y=small?465:452;
        time=ui.label(panel,"",edge,y,width-edge*2,20,13,INK,false);
        totalTime=ui.label(panel,"",width-edge-58,y,58,20,13,INK,false);
        totalTime.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        bar=ui.put(panel,new View(a),edge+54,y+9,width-edge*2-108,3);
        bar.setBackgroundColor(0x60ffffff);
        played=ui.put(panel,new View(a),edge+54,y+9,1,3);
        played.setBackgroundColor(0xffed493f);
        knob=ui.put(panel,new View(a),edge+49,y+5,10,10);
        knob.setBackground(ui.box(INK,0,5));
        if(small){
            ui.label(panel,title(),edge,486,LEFT-edge-238,26,15,INK,true);
            status=ui.label(panel,"",LEFT-232,486,214,26,13,MUTED,false);
            status.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        }
        updateTime();
    }
    private TextView totalTime;
    private View knob;
    private void full(){reset(FULL);}
    private TextView cell(String text,int x,int y,int w,int h,int size,boolean selected,Runnable action) {
        TextView v=ui.label(panel,text,x,y,w,h,size,INK,true);
        v.setGravity(Gravity.CENTER);
        v.setFocusable(true);
        v.setOnClickListener(view->{
            if(closed||loadingSeason||busy()&&!locked&&pane!=REST)return;
            if(pane==EPISODES)menus.focusTool(choices.indexOf(view),tools,show.seasons.size()>1,browseData.retryable);
            action.run();
        });
        v.setOnFocusChangeListener((view,active)->styleCell(v,selected,active));
        styleCell(v,selected,false);
        choices.add(v);
        return v;
    }
    private void styleCell(TextView v,boolean selected,boolean active){
        boolean ep=selected&&pane==EPISODES;
        int bg=ep?0xffc9332a:active?Color.WHITE:pane==CONTROLS||pane==SETTINGS||pane==SPEED||pane==QUALITY||pane==TIMER?0:0x16ffffff;
        v.setTextColor(ep?INK:active?BG:selected?0xffff897b:INK);
        int edge=active&&pane==EPISODES?(ep?INK:ACCENT):0;
        boolean round=pane==REST||pane==CONTROLS&&v.getLayoutParams().width<=ui.u(38);
        v.setBackground(ui.box(bg,edge,round?22:7));
        for(android.graphics.drawable.Drawable icon:v.getCompoundDrawables())if(icon!=null)icon.setTint(v.getCurrentTextColor());
    }
    private void option(String text,int x,int y,int w,boolean selected,Runnable action){
        cell(text,x,y,w,43,16,selected,action);
    }
    private void arm(){a.main.removeCallbacks(hide);if(exo!=null)a.main.postDelayed(hide,4800);}
    private void choose(int target){
        if(choices.isEmpty())return;
        focus=Remote.move(target,0,choices.size());
        if(pane==EPISODES)menus.focusTool(focus,tools,show.seasons.size()>1,browseData.retryable);
        if(pane==SETTINGS&&settingsHint!=null)settingsHint.setText(focus==autoSlot?
            "↑ ↓ 选择      确定切换      返回上级":"↑ ↓ 选择      确定进入      返回上级");
        Ui.focus(choices.get(focus));
        if(pane==CONTROLS)arm();
    }
    private void transport(int code,String name,int x,boolean enabled,Runnable action){
        TextView v=cell("",x,475,36,36,16,false,action);
        v.setContentDescription(name);
        glyph(v,code,19);
        if(!enabled){
            choices.remove(choices.size()-1);v.setFocusable(false);v.setEnabled(false);v.setAlpha(.36f);
        }
    }
    private void glyph(TextView v,int code,int n){
        PlayerGlyph icon=new PlayerGlyph(code);
        icon.setBounds(0,0,ui.u(n),ui.u(n));
        icon.setTint(v.getCurrentTextColor());
        v.setCompoundDrawables(icon,null,null,null);
        int pad=v.getText().length()==0?(v.getLayoutParams().width-ui.u(n))/2:ui.u(8);
        v.setPadding(pad,0,pad,0);v.setCompoundDrawablePadding(ui.u(5));
    }
    private void updatePlayIcon(){
        if(playIcon==null||exo==null)return;
        boolean play=exo.getPlayWhenReady();
        playIcon.setContentDescription(play?"暂停":"播放");
        glyph(playIcon,play?1:2,20);
    }
    private void controls(boolean settings){
        reset(CONTROLS);
        if(hasEpisodes())transport(0,"上一集",52,previous()>=0,()->skip(-1));
        transport(1,"播放",hasEpisodes()?92:52,true,this::toggle);
        playIcon=choices.get(choices.size()-1);updatePlayIcon();
        if(hasEpisodes())transport(3,"下一集",132,data.next(index)>=0,()->skip(1));
        int left=hasEpisodes()?183:100;
        String reason=barrier(false);
        int reasonWidth=reason.isEmpty()?0:Math.min(154,reason.length()*14+12);
        ui.label(panel,title(),left,474,723-left-reasonWidth,38,16,INK,true);
        if(reasonWidth>0)ui.label(panel,reason,723-reasonWidth,474,reasonWidth,38,13,0xffffab9d,false);
        episodesSlot=choices.size();
        if(hasEpisodes())glyph(cell("选集",734,475,81,36,16,false,this::openPicker),4,18);
        settingsSlot=choices.size();
        glyph(cell("设置",823,475,85,36,16,false,()->settings(SPEED)),5,18);
        choose(settings?settingsSlot:episodesSlot);
    }
    private void toggle(){
        if(exo==null||failed||busy()||ended())return;
        if(exo.getPlayWhenReady()){
            exo.pause();
            if(pane==FULL&&exo!=null&&!locked&&playback()==PlayerMenus.Playback.PAUSED){
                hideNote();feedback.pause(exo.getCurrentPosition(),exo.getDuration());syncPause();
            }
        }else{feedback.clear();exo.play();hideNote();}
        if(pane==CONTROLS)arm();
    }
    private void skip(int delta){
        int n=delta>0?data.next(index):previous();
        if(n<0){note(hasEpisodes()?"请手动选集":"暂无其他分集",2000);return;}
        begin(n);
    }
    private void header(String text){
        boolean top=pane==SETTINGS||pane==EPISODES;
        TextView title=ui.label(panel,(top?"":"‹  ")+text,RAIL_X+3,27,197,34,20,INK,true);
        if(!top)title.setOnClickListener(v->back());
        if(top)ui.label(panel,"×",RAIL_X+200,27,30,34,23,MUTED,false).setOnClickListener(v->back());
    }
    private TextView hint(String text){return ui.label(panel,text,RAIL_X+2,482,232,30,12,MUTED,false);}
    private int row(String text,boolean selected,Runnable action){
        int slot=choices.size();
        TextView v=cell(text,RAIL_X,66+slot*51,233,44,16,selected,action);
        v.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
        v.setPadding(ui.u(12),0,ui.u(8),0);
        return slot;
    }
    private boolean hasQuality(){return online()?ticket.options.size()>1:a.localHls&&side>360;}
    private int preference(String name,String value,int icon,Runnable action){
        int slot=choices.size(),y=66+slot*51;
        boolean toggle=icon==9,timer=icon==10;
        if(toggle||timer||icon==11)y+=14;
        if(toggle||timer&&autoSlot<0){
            ui.put(panel,new View(a),RAIL_X+6,y-12,220,1).setBackgroundColor(0x25ffffff);
        }
        TextView entry=cell(name,RAIL_X,y,233,44,16,false,action);
        entry.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
        entry.setContentDescription(value.isEmpty()?name:name+" "+value);
        glyph(entry,icon,18);
        if(toggle){
            ui.put(panel,new View(a),RAIL_X+176,y+11,42,22).setBackground(ui.box(autoplay?0xffee584b:0xff656872,0,11));
            ui.put(panel,new View(a),autoplay?RAIL_X+198:RAIL_X+178,y+13,18,18).setBackground(ui.box(INK,0,10));
        }else{
            TextView current=ui.label(panel,value+"   ›",timer?RAIL_X+102:RAIL_X+81,y,timer?118:139,44,14,MUTED,false);
            if(timer)timerValue=current;
            current.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            entry.setOnFocusChangeListener((v,active)->{
                styleCell(entry,false,active);
                current.setTextColor(active?0xff35363b:MUTED);
            });
        }
        return slot;
    }
    private void settings(int target){
        reset(SETTINGS);header("播放设置");
        speedSlot=preference("倍速",speedText(),6,this::speed);
        qualitySlot=hasQuality()?preference("画质",qualityValue(),7,this::quality):-1;
        aspectSlot=preference("画面",ASPECTS[aspect]+(zoom()==1f?"":" · "+Math.round(zoom()*100)+"%"),8,this::aspects);
        autoSlot=-1;
        if(!data.orderPending&&current().number>0&&data.numbered>1&&!data.ambiguous.contains(current().number)){
            autoSlot=preference("自动连播",autoplay?"开":"关",9,
                ()->{prefs.autoplay=autoplay=!autoplay;invalidateNext();settings(SETTINGS);});
        }
        timerSlot=preference("定时停播",sleep.summary(now()),10,this::timerMenu);
        mediaSlot=preference("媒体信息","",11,this::mediaInfo);
        settingsHint=hint("");
        choose(target==MEDIA?mediaSlot:target==TIMER?timerSlot:target==QUALITY&&qualitySlot>=0?qualitySlot:target==ASPECT?aspectSlot:target==SETTINGS?autoSlot:speedSlot);
    }
    private void mediaInfo(){
        reset(MEDIA);header("媒体信息");
        media=new PlayerMedia(a,ui,panel);
        media.update(exo,videoDecoder,playlist());
        option("返回设置",RAIL_X,451,233,false,this::back);
        choose(0);
    }
    private void updateTimerLabel(){
        String summary=sleep.summary(now());
        String label=a.getString(R.string.tv_timer_summary,summary);
        if(label.contentEquals(timerValue.getText()))return;
        timerValue.setText(label);
        choices.get(timerSlot).setContentDescription("定时停播 "+summary);
    }
    private void timerMenu(){timerMenu(sleep.choice().ordinal());}
    private void timerMenu(int target){
        reset(TIMER);header("定时停播");
        for(SleepTimer.Choice choice:SleepTimer.Choice.values()){
            boolean selected=choice==sleep.choice();
            row(choice.title+(selected?"    ✓":""),selected,()->{
                sleep.set(choice,now());
                scheduleSleep();
                invalidateNext();
                settings(TIMER);
            });
        }
        hint("↑ ↓ 选择      确定应用      返回上级");
        choose(target);
    }
    private final Runnable sleepAlarm=this::stopForTimer;
    private void scheduleSleep(){
        a.main.removeCallbacks(sleepAlarm);
        long delay=sleep.delay(now());
        if(delay>=0)a.main.postDelayed(sleepAlarm,delay);
    }
    private void stopForTimer(){
        if(closed||locked||a.stopped||exo==null||!sleep.due(now()))return;
        sleep.clear();
        a.main.removeCallbacks(sleepAlarm);
        invalidateNext();
        if(failed||ending!=null){
            if(loadingSeason){requestSeason++;loadingSeason=false;hideNote();}
            if(pane==TIMER)timerMenu(focus);
            return;
        }
        scrub.cancel();
        closeSeekWindow();
        exo.pause();
        if(locked||closed||exo==null)return;
        cancelWait();
        clearTransfer();
        warmedTicket=false;
        finishAnimation();
        if(!firstFrame||loading||changing()){
            // Invalidate any in-flight source. Resolve again on explicit resume.
            firstFrame=loading=changingQuality=restoringQuality=retryQuality=false;
            exo.stop();
        }
        hideNote();
        reset(REST);
        ui.label(panel,"已到定时停播时间",299,207,362,42,22,INK,true).setGravity(Gravity.CENTER);
        option("继续观看",307,282,164,false,()->{
            full();
            if(firstFrame&&exo.getPlaybackState()==Player.STATE_READY)exo.play();
            else{
                if(firstFrame)savedPosition=Math.max(0,exo.getCurrentPosition());
                if(current().online)resolve(true);
                else prepare(savedPosition,true);
            }
        });
        option("退出播放",489,282,164,false,()->close(true));
        choose(0);
        trace("sleep timer reached");
    }
    private void speed(){
        reset(SPEED);header("倍速");
        for(int i=0;i<SPEEDS.length;i++){
            int n=i;
            row(SPEEDS[i]+"×"+(i==1?"    正常速度":"")+(i==prefs.speed?"    ✓":""),i==prefs.speed,()->{
                prefs.speed=n;exo.setPlaybackSpeed(SPEEDS[n]);settings(SPEED);
            });
        }
        hint("↑ ↓ 选择      确定应用      返回上级");choose(prefs.speed);
    }
    private void quality(){quality(online()?variant:0);}
    private void quality(int cursor){
        reset(QUALITY);header("画质");int target=0;
        if(online()){
            group=cursor/8*8;
            for(int i=group;i<Math.min(group+8,ticket.options.size());i++){
                int n=i;
                String label=PlayerMenus.sourceLabel(ticket.options.get(i).label,originalSide);
                row(label+(i==variant?"    ✓":""),i==variant,()->changeQuality(0,n));
            }
            target=cursor-group;
        }else for(int h:new int[]{0,720,480,360}){
            if(h>0&&(!a.localHls||side<=h))continue;
            if(h==quality)target=choices.size();
            row((h==0?"原画    "+resolution():h+"P")+(h==quality?"    ✓":""),h==quality,()->changeQuality(h,0));
        }
        hint("↑ ↓ 选择      确定应用      返回上级");choose(target);
    }
    private void rememberQuality(){
        if(online())preferredVariant=ticket.options.get(variant).label;
        else preferredHeight=quality;
    }
    private void changeQuality(int height,int choice){
        if(changing())return;
        if(height==quality&&choice==variant&&!failed){rememberQuality();settings(QUALITY);return;}
        wasPlaying=ending==null&&(failed||exo.getPlayWhenReady());
        qualityPosition=failed?savedPosition:exo.getCurrentPosition();
        if(firstFrame&&!failed){
            progress.running(false,now());
            save(false,false);
        }
        if(ending!=null)qualityPosition=Math.max(0,qualityPosition-100);
        previousQuality=quality;previousVariant=variant;
        retryQuality=failed;
        changingQuality=!failed;nextEpisode=false;
        quality=height;variant=choice;
        prepare(qualityPosition,wasPlaying);
    }
    private void restoreQuality(){
        changingQuality=false;restoringQuality=true;quality=previousQuality;variant=previousVariant;
        prepare(qualityPosition,wasPlaying);
    }
    private void aspects(){aspects(aspect);}
    private void aspects(int selected){
        reset(ASPECT);header("画面");
        ui.label(panel,"画面比例",RAIL_X+4,67,202,24,14,MUTED,false);
        for(int i=0;i<7;i++){
            int n=i;
            TextView mode=cell(ASPECTS[i]+(i==aspect?" ✓":""),RAIL_X+(i<4?i%2*119:(i-4)*79),97+i/2*50-(i==6?50:0),i<4?113:74,43,13,i==aspect,
                ()->{aspect=n;prefs.modes.put(show.key,n);prefs.zoom.remove(show.key);resize();settings(ASPECT);});
            mode.setContentDescription(ASPECTS[i]+(i==aspect?" 已选":""));
            if(i<4){
                PlayerFeedback.ModeIcon icon=new PlayerFeedback.ModeIcon(i);
                icon.setBounds(0,0,ui.u(17),ui.u(17));
                icon.setTint(mode.getCurrentTextColor());
                mode.setCompoundDrawables(icon,null,null,null);
                mode.setPadding(ui.u(8),0,ui.u(5),0);
                mode.setCompoundDrawablePadding(ui.u(3));
            }
        }
        ui.label(panel,"缩放",RAIL_X+1,261,43,36,14,MUTED,false);
        ui.label(panel,Math.round(zoom()*100)+"%",RAIL_X+86,261,55,36,14,INK,true);
        cell("−",RAIL_X+42,261,36,36,17,false,()->zoom(7,Math.max(1f,zoom()/1.1f)));
        cell("+",RAIL_X+140,261,36,36,17,false,()->zoom(8,Math.min(3f,zoom()*1.1f)));
        cell("复位",RAIL_X+182,261,51,36,13,false,()->zoom(9,1f));
        String dir=direction()==1?"竖屏":"横屏";
        int defaultMode=prefs.defaults[direction()];
        ui.label(panel,dir+"默认比例    "+ASPECTS[defaultMode],RAIL_X+4,311,224,27,14,MUTED,false);
        boolean change=aspect!=defaultMode;
        if(change)cell("设为"+dir+"默认",RAIL_X,345,113,42,13,false,()->{
            prefs.defaults[direction()]=aspect;aspects();note("已设为"+dir+"默认比例",1400);
        });
        if(prefs.modes.containsKey(show.key))cell("清除本剧设置",change?RAIL_X+119:RAIL_X,345,change?114:233,42,13,false,()->{
            prefs.modes.remove(show.key);prefs.zoom.remove(show.key);aspect=prefs.defaults[direction()];resize();aspects();
            note("已恢复"+dir+"默认比例",1400);
        });
        TextView help=ui.label(panel,"铺满屏幕会裁去边缘，拉伸平铺会改变画面比例。",RAIL_X+2,choices.size()>10?398:344,226,63,14,MUTED,false);
        help.setMaxLines(2);
        hint("方向键选择     确定应用     返回上级");choose(selected);
    }
    private void zoom(int target,float value){
        prefs.zoom.put(show.key,value);prefs.modes.put(show.key,aspect);resize();aspects(target);
    }

    private void openPicker(){
        openPicker(season,data,index);
    }
    private void openPicker(Library.Season target,Library.Detail detail,int selected){
        menus.open();
        pageFocus=new EpisodePages.Memory();
        seasonWindow=new Remote.PageMemory();
        enterSeason(target,detail);
        picker(selected);
    }
    private int pickerTool(){return menus.toolSlot(tools,show.seasons.size()>1,browseData.retryable);}
    private int pageCount(){return grid.pages();}
    private void enterSeason(Library.Season target,Library.Detail detail){
        browseSeason=target;browseData=detail;
        grid=new EpisodePages.Grid(target,detail,PAGE);
        rangeWindow=new Remote.PageMemory();
    }
    private void picker(int target){
        reset(EPISODES);
        pick=Remote.move(target,0,browseData.episodes.size());
        int page=grid.page(pick),first=grid.first(page);
        pickFirst=grid.firstIndex(page);
        String count=EpisodePages.count(browseSeason,browseData);
        seasonCounts.put(EpisodePages.scope(browseSeason),count);
        ui.label(panel,"选集",RAIL_X+2,28,46,30,19,INK,true);
        TextView summary=ui.label(panel,count,RAIL_X+50,28,150,30,14,MUTED,false);
        if(summary.getPaint().measureText(count)>ui.u(150)){
            summary.setMaxLines(2);summary.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(12));
        }
        ui.label(panel,"×",RAIL_X+204,27,29,33,23,MUTED,false).setOnClickListener(v->back());
        nowPlaying=ui.label(panel,"",RAIL_X+2,57,232,25,14,0xffffac95,true);
        updateNowPlaying();
        int x=RAIL_X;
        boolean retry=browseData.retryable;
        boolean four=retry&&show.seasons.size()>1&&pageCount()>1;
        if(show.seasons.size()>1){
            cell("第"+browseSeason.number+"季 ˅",x,84,four?54:66,30,four?11:13,false,
                ()->seasons(show.seasons.indexOf(browseSeason)));x+=four?58:70;
        }
        if(pageCount()>1){
            cell(grid.caption(page)+" ˅",x,84,four?71:91,30,four?11:12,false,()->{digits="";ranges(grid.page(pick));});
            x+=four?75:95;
        }
        cell("当前集",x,84,four?51:65,30,four?12:13,false,this::openPicker);
        if(retry)cell("重试",x+(four?55:69),84,four?45:62,30,13,false,()->browse(browseSeason,true));
        tools=choices.size();
        String pageGap=null;
        for(int slot=first;slot<=grid.last(page);slot++){
            int j=slot-first,n=grid.index(slot),y=PlayerMenus.GRID_TOP+j/3*PlayerMenus.ROW_STEP;
            if(n<0){
                String label=grid.missing(slot);
                TextView gap=ui.label(panel,label,RAIL_X+j%3*79,y,73,32,label.length()>6?10:12,DIM,false);
                gap.setGravity(Gravity.CENTER);
                gap.setBackground(ui.box(0x09ffffff,0,7));
                String missing=grid.name(slot)+" 暂缺";
                gap.setContentDescription(missing);
                if(pageGap==null)pageGap=missing;
                gap.setEnabled(false);
                gap.setFocusable(false);
                continue;
            }
            Library.Episode entry=browseData.episodes.get(n);
            boolean on=browseSeason==season&&n==index;
            String name=entry.number==0?"长视频":"第"+entry.number+"集";
            TextView v=cell((on?"▶ ":entry.complete?"✓ ":"")+name,RAIL_X+j%3*79,y,73,32,entry.number>999?11:13,on,()->{
                if(on){if(failed)failure();else if(ended())endPanel(PlayerMenus.Entry.EPISODES);else full();}
                else begin(browseSeason,browseData,n,false);
            });
            // The live playback state is announced by the heading. The selected cell
            // still identifies this episode while paused, buffering or interrupted.
            v.setContentDescription(entry.displayName()+(on?" 当前集":entry.complete?" 已看":""));
            float fraction=0;
            if(!on&&!entry.complete){
                String key=positionKey(browseSeason,entry);
                Long at=temporaryPositions.get(key),length=knownDurations.get(key);
                long duration=length==null?entry.durationMs:length;
                if(duration<=0&&entry.id.equals(browseSeason.resumeId))duration=browseSeason.resumeDurationMs;
                fraction=PlayerMenus.partial(at==null?entry.position:at,duration);
            }
            if(on||fraction>0){
                View line=ui.put(panel,new View(a),RAIL_X+6+j%3*79,y+27,61,2);
                line.setBackgroundColor(on?INK:0xffed493f);
                line.setPivotX(0);
                if(on){currentProgress=line;updateEpisodeProgress();}
                else line.setScaleX(fraction);
            }
        }
        String msg=browseData.retryable?"部分分集暂未加载":browseData.orderPending?"请手动选集":"";
        if(pageGap!=null)msg=pageGap;
        if(!browseData.retryable&&browseSeason==season&&data.next(index)<0&&current().number>0){
            String reason=barrier(false);
            if(!reason.isEmpty())msg=reason;
        }
        if(pageCount()>1){
            if(!msg.isEmpty())ui.label(panel,msg,RAIL_X+2,472,232,18,12,MUTED,false);
            ui.label(panel,"翻页键切页     第 "+(page+1)+" / "+pageCount()+" 页",RAIL_X+2,PlayerMenus.PAGE_LABEL_Y,232,18,12,MUTED,false);
        }else if(!msg.isEmpty())hint(msg);
        choose(tools+pick-pickFirst);
    }
    private void updateNowPlaying(){
        if(nowPlaying==null)return;
        PlayerMenus.Playback state=playback();
        String label=state==PlayerMenus.Playback.PLAYING?"正在播放":state.label;
        updateLabel(nowPlaying,a.getString(R.string.tv_player_current,label,
            browseSeason==season?current().displayName():PlayerMenus.episodeLabel(season,current())));
    }
    private void updateEpisodeProgress(){
        if(currentProgress!=null&&exo!=null)
            currentProgress.setScaleX(PlayerMenus.partial(exo.getCurrentPosition(),exo.getDuration()));
    }
    private int group;
    private void seasons(int n){
        reset(SEASONS);header("选择分季");
        ui.label(panel,"当前集  "+PlayerMenus.episodeLabel(season,current()),RAIL_X+2,61,232,26,14,MUTED,false);
        group=n/18*18;
        for(int i=group;i<Math.min(group+18,show.seasons.size());i++){
            int j=i-group;
            Library.Season s=show.seasons.get(i);
            String count=seasonCounts.get(EpisodePages.scope(s));
            String label=(s==browseSeason?"✓ ":"")+"第"+s.number+"季";
            String meta=count!=null?EpisodePages.seasonTile(count):EpisodePages.summary(s);
            if(s==season)label="▶ 第"+s.number+"季";
            TextView entry=cell(label+(meta.isEmpty()?"":"\n"+meta),RAIL_X+j%3*79,89+j/3*59,73,52,12,s==browseSeason,()->browse(s));
            entry.setContentDescription(label+" "+(count!=null?count:meta));
            entry.setMaxLines(2);
            entry.setLineSpacing(ui.u(3),1);
        }
        hint("确定查看分集，返回取消");choose(n-group);
    }
    private void cancelOpeningSeason(){
        if(openingSeason==null)return;
        openingSeason.cancel();
        seasonReads.remove(openingSeason);
        openingSeason=null;
    }
    // A season picked inside the player uses the same two deliveries as a
    // detail visit. Only the first delivery may navigate or start a video.
    private void readSeason(Library.Season target,boolean allowLocal,SeasonCatalog.Read.Result first){
        cancelOpeningSeason();
        int request=++requestSeason,screen=a.request();
        SeasonCatalog.Read read;
        try{
            read=new SeasonCatalog.Read(origin,host.account,show,target,localSeasons,a.main::post);
        }catch(java.io.IOException error){first.ready(null,error);return;}
        openingSeason=read;
        seasonReads.add(read);
        class Delivery implements SeasonCatalog.Read.Result {
            Library.Detail initial;
            @Override public void ready(Library.Detail result,Exception failure){
                if(result==null||!result.supplementing)seasonReads.remove(read);
                if(closed||locked||!a.current(screen)||a.station!=origin||a.directory!=host.account)return;
                if(openingSeason==read)openingSeason=null;
                if(initial==null&&(requestSeason!=request||exo==null)){read.cancel();seasonReads.remove(read);return;}
                if(initial!=null&&data!=initial&&(browseData!=initial||!drawer()))return;
                if(failure instanceof Station.Denied){a.denied(origin);return;}
                if(failure instanceof Station.Limit){limit(failure.getMessage());return;}
                if(initial==null){
                    if(result!=null&&result.supplementing)initial=result;
                    first.ready(result,failure);
                }else if(failure==null)supplement(target,initial,result);
                else if(data==initial||browseData==initial&&drawer()){
                    // Never use a conflicting platform identity as a new playback source.
                    if(data==initial)close(true);
                    else {openPicker();note("本季信息已变化，请重新选择",1800);}
                }
            }
        }
        Delivery delivery=new Delivery();
        if(allowLocal&&!target.online)read.onLocal(local->delivery.ready(local,null));
        read.start(a.io,delivery);
    }
    private void browse(Library.Season s){browse(s,false);}
    private void browse(Library.Season s,boolean retry){
        if(s==browseSeason&&!retry){picker(pick);return;}
        pageFocus.remember(grid,pick);
        String anchor=browseData.episodes.get(pick).id;
        menus.remember(EpisodePages.scope(browseSeason),anchor);
        if(s==season&&!retry){showSeason(s,data);return;}
        note(retry?"正在重新加载分集":"正在加载第 "+s.number+" 季",1200);
        readSeason(s,!retry,(detail,problem)->{
            if(problem!=null){note("本季加载失败，按确定重试",2100);return;}
            if(detail.episodes.isEmpty()){note("本季暂无可播放分集",1600);return;}
            if(retry&&detail.retryable){note("分集暂时无法加载，请稍后重试",1900);return;}
            if(s==season){
                int matched=PlayerMenus.playingIndex(detail,current());
                if(matched<0){note("当前集已变更，请返回重新选集",1900);return;}
                SeasonCatalog.carryProgress(data,detail);
                index=confirmedIndex=matched;
                data=confirmedData=detail;
            }
            detail.apply(s,origin.user.isEmpty());
            addRelated(detail);
            if(retry)menus.remember(EpisodePages.scope(s),anchor);
            hideNote();showSeason(s,detail);
        });
    }
    private void showSeason(Library.Season s,Library.Detail detail){
        enterSeason(s,detail);
        int target=detail.index(menus.cursor(EpisodePages.scope(s)));
        if(target<0)target=s==season?index:detail.index(s.resumeId);
        picker(Math.max(target,0));
    }
    private void ranges(int n){
        reset(RANGE);header("分集范围");
        int batch=EpisodePages.RANGE_BATCH,columns=EpisodePages.RANGE_COLUMNS;
        group=n/batch*batch;
        for(int i=group;i<Math.min(pageCount(),group+batch);i++){
            int k=i,j=i-group;
            int x=RAIL_X+j%columns*119,y=96+j/columns*44;
            boolean selected=i==grid.page(pick),playing=browseSeason==season&&i==grid.page(index);
            String label=grid.range(i);
            TextView item=cell(label,x,y,113,39,label.length()>9?12:14,selected,()->{
                int page=digits.isEmpty()?k:EpisodePages.page(digits,pageCount());
                if(page<0||page>=pageCount()){note("请输入 1 至 "+pageCount()+" 的页码",1500);return;}
                picker(pageFocus.choose(grid,pick,page));
            });
            item.setContentDescription("第 "+(i+1)+" 页 "+label+(selected?" 已选":"")+(playing?" 当前集所在页":""));
            if(selected)ui.label(panel,"✓",x+3,y,14,13,11,0xffed594e,true);
            if(playing)ui.put(panel,new View(a),x+40,y+33,33,3).setBackground(ui.box(0xffed594e,0,2));
        }
        String summary=digits.isEmpty()?"第 "+(n+1)+" / "+pageCount()+" 页    "+grid.range(n)+" · "+grid.playable(n)+" 项":
            "输入页码 "+digits+" / "+pageCount()+"   确定跳转";
        ui.label(panel,summary,RAIL_X+2,61,230,34,13,MUTED,false);
        ui.label(panel,"数字键选页    ✓ 已选页    ━ 当前集",RAIL_X+2,451,230,29,12,MUTED,false);
        hint("确定定位到分集    返回取消");choose(n-group);
    }
    private boolean ended(){return ending!=null||exo!=null&&exo.getPlaybackState()==Player.STATE_ENDED;}
    private void endPanel(PlayerMenus.Entry from){
        reset(END);
        hideNote();
        boolean complete=EndActions.seasonEnd(season,data,index);
        boolean finale=EndActions.seriesEnd(season,data,index);
        Library.Season following=EndActions.nextSeason(season,data,index,show.seasons);
        boolean allowed=following!=null&&host.account.online(following.source)&&(!following.mature||host.account.adult);
        ending=finale?"全剧已播完":complete?"本季已播完":PlayerMenus.ending(barrier(true),autoplay);
        if(!complete&&"本季已播完".equals(ending))ending="本集已播完";
        ui.label(panel,ending,54,385,820,39,23,INK,true);
        if(finale){
            List<Library.Show> related=host.account.local?
                EndActions.similar(show,season,host.visibleLocal()):Collections.emptyList();
            option("重新观看",54,438,133,false,this::rewatch);
            if(!related.isEmpty())option("看看同类",199,438,133,false,()->similar(related));
            option("返回",related.isEmpty()?199:344,438,112,false,()->close(true));
            choose(from==PlayerMenus.Entry.SIMILAR&&!related.isEmpty()?1:0);
            return;
        }
        if(allowed){
            option("看第 "+following.number+" 季",54,438,153,false,()->loadEndSeason(following,false));
            option("选集",219,438,112,false,this::openPicker);
            option("返回",343,438,112,false,()->close(true));
            choose(from==PlayerMenus.Entry.EPISODES?1:0);
            return;
        }
        if(data.next(index)<0&&(data.partial||data.orderPending||season.waiting||
                !data.ambiguous.isEmpty()||data.firstGap>0||current().number>0&&current().number<season.knownTotal())){
            option("选集",54,438,122,false,this::openPicker);
            option("返回",188,438,112,false,()->close(true));
            choose(0);return;
        }
        // A replay starts a fresh episode clock and viewing pulse, even for the same id.
        option("重播本集",54,438,127,false,()->begin(index));
        int x=192;
        boolean episodes=hasEpisodes(),next=data.next(index)>=0;
        if(episodes){option("选集",x,438,112,false,this::openPicker);x+=123;}
        if(next){option("播放下一集",x,438,142,false,()->skip(1));x+=153;}
        option("设置",x,438,112,false,()->settings(SPEED));
        option("返回",x+123,438,112,false,()->close(true));
        choose(PlayerMenus.endSlot(from,episodes,next));
    }
    private void rewatch(){
        if(season.seasonKnown&&season.number>1){
            Library.Season first=null;
            for(Library.Season s:show.seasons){
                if(!s.seasonKnown||s.number!=1||!s.source.equals(season.source)||s.mature!=season.mature)continue;
                if(!s.seriesKey.isEmpty()&&!season.seriesKey.isEmpty()&&!s.seriesKey.equals(season.seriesKey))continue;
                if(first!=null&&!first.id.equals(s.id)){openPicker();return;}
                first=s;
            }
            if(first!=null){loadEndSeason(first,true);return;}
            openPicker();return;
        }
        if(data.episodes.get(0).number==1)begin(season,data,0,true);
        else openPicker();
    }
    // A season reached inside the player can reveal additional related seasons.
    // Add them only to this visit, preserving any more recent local resume state.
    private void addRelated(Library.Detail detail){
        if(detail.partial||detail.related.isEmpty())return;
        Set<String> ids=new HashSet<>();
        for(Library.Season s:show.seasons)ids.add(s.key());
        for(Library.Season s:detail.related){
            if(!host.account.online(s.source)||s.mature&&!host.account.adult||!ids.add(s.key()))continue;
            host.restoreSeason(s);
            show.seasons.add(s);
            additionalVisits.add(new Library.VisitHistory(Library.Show.online(s)));
        }
        Collections.sort(show.seasons,(x,y)->Integer.compare(x.number,y.number));
    }
    // Only confirmation loads another season. A late response cannot revive a
    // dismissed end card or replace the episode that actually reached first frame.
    private void loadEndSeason(Library.Season target,boolean replay){
        if(loadingSeason||pane!=END||closed||locked||a.station!=origin||a.directory!=host.account)return;
        loadingSeason=true;
        note("正在加载第 "+target.number+" 季",0);
        readSeason(target,true,(detail,failure)->{
            if(!loadingSeason||pane!=END)return;
            loadingSeason=false;hideNote();
            if(failure!=null){note("本季加载失败，按确定重试",2000);return;}
            if(detail.episodes.isEmpty()){note("本季暂无可播放分集",1800);return;}
            host.restoreSeason(target);
            detail.apply(target,origin.user.isEmpty());
            addRelated(detail);
            int selected=replay?detail.orderPending||!detail.ambiguous.isEmpty()||
                detail.episodes.get(0).number!=1?-1:0:detail.primary(target);
            if(selected<0)openPicker(target,detail,Math.max(0,detail.saved(target)));
            else begin(target,detail,selected,replay||detail.fromStart(target,selected));
        });
    }
    private void similar(List<Library.Show> items){
        reset(SIMILAR);header("看看同类");
        for(int i=0;i<items.size();i++){
            Library.Show candidate=items.get(i);
            Library.Season s=candidate.latest();
            int y=66+i*82;
            TextView item=cell(candidate.title,RAIL_X,y,232,73,15,false,()->{
                if(closed||a.station!=origin||a.directory!=host.account)return;
                close(true);
                if(a.station==origin&&a.directory==host.account)host.open(candidate,false);
            });
            item.setMaxLines(2);item.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
            item.setPadding(ui.u(64),0,ui.u(8),0);
            ImageView image=ui.put(panel,new ImageView(a),RAIL_X+8,y+6,45,61);
            image.setScaleType(ImageView.ScaleType.CENTER_CROP);
            image.setBackground(ui.box(PANEL,0,5));image.setClipToOutline(true);
            a.posters.bind(image,origin,s.poster.isEmpty()?s.wide:s.poster);
        }
        hint("确定查看详情    返回片尾");choose(0);
    }

    private void rejected(String reason){
        if(closed||locked||a.station!=origin)return;
        if(reason!=null)limit(reason);
        else a.denied(origin);
    }
    void limit(String reason){
        if(closed||locked||a.station!=origin)return;
        locked=failed=true;
        autoplay=loading=playingBeforeStop=false;
        if(viewing!=null)viewing.close();
        // 清掉已缓冲媒体并停止状态轮询，遥控器只接受确认或返回，不允许连播或切画质重新起播。
        release();
        surface.setVisibility(View.INVISIBLE);
        hideNote();
        reset(ERROR);
        ui.label(panel,reason,54,395,850,33,17,MUTED,false);
        option("返回",54,435,149,false,()->close(true));
        choose(0);
    }
    private void failure(){
        closeSeekWindow();scrub.cancel();
        cancelWait();invalidateNext();clearTransfer();warmedTicket=false;
        hideNote();
        reset(ERROR);
        boolean alternative=(!current().online||ticket!=null)&&hasQuality();
        String desc=alternative?"请检查连接或更换画质。":"请检查连接后重试。";
        ui.label(panel,"播放中断    "+format(savedPosition)+"    "+desc,54,395,822,33,17,MUTED,false);
        option("重试",54,435,130,false,()->{if(current().online)resolve(!ended());else prepare(savedPosition,!ended());});
        if(alternative)option("切换画质",198,435,149,false,this::quality);
        if(hasEpisodes())option("选集",alternative?361:198,435,130,false,this::openPicker);
        option("返回",(alternative?361:198)+(hasEpisodes()?144:0),435,130,false,()->close(true));
        choose(0);
    }
    private static String format(long ms) {
        return PlayerFeedback.stamp(ms);
    }
    // Reassigning identical text every 400 ms keeps older TVs and accessibility
    // services busy even when the drawer is paused on a stationary frame.
    private static void updateLabel(TextView view,String text){
        if(!text.contentEquals(view.getText()))view.setText(text);
    }
    private void updateTime() {
        if(time==null || exo==null)return;
        if(media!=null)media.update(exo,videoDecoder,playlist());
        long total=exo.getDuration(), pos=exo.getCurrentPosition();
        updateEpisodeProgress();
        updateNowPlaying();
        updateLabel(time,format(pos));
        updateLabel(totalTime,total>0?format(total):"--:--");
        if(status!=null)updateLabel(status,a.getString(R.string.tv_media_info,playback().label,quality==0&&!online()?resolution():qualityLabel(),speedText()));
        int width=total>0?(int)Math.min(bar.getLayoutParams().width,Math.round(bar.getLayoutParams().width*pos/(double)total)):0;
        ViewGroup.LayoutParams params=played.getLayoutParams();
        if(params.width!=width){params.width=width;played.setLayoutParams(params);knob.setTranslationX(width);}
    }


    private void closeSeekWindow(){
        a.main.removeCallbacks(preparePreview);
        feedback.removeCallbacks(movePointer);
        if(seekWindow!=null){seekWindow.close();seekWindow=null;}
        if(viewing!=null)viewing.preview(false);
    }
    private final Runnable preparePreview=this::preparePreview;
    boolean ownsPreview(Surface video,MediaItem item){
        return scrub.pending()&&firstFrame&&pane==FULL&&exo!=null&&!locked&&!closed&&!failed
            &&surface.getHolder().getSurface()==video&&item.equals(exo.getCurrentMediaItem());
    }
    private void preparePreview(){
        if(seekWindow!=null||!scrub.pending()||pane!=FULL||closed||locked||failed||exo==null
                ||a.stopped||!a.hasWindowFocus()||a.station!=origin||a.directory!=host.account)return;
        if(viewing!=null&&!viewing.preview(true))return;
        seekWindow=new SeekWindow(a,origin,exo.getCurrentMediaItem(),feedback,videoAspect,this::rejected);
        if(!season.mature&&!seeking)seekWindow.prepare(surface.getHolder().getSurface());
    }
    private final Runnable movePointer=new Runnable(){
        @Override public void run(){
            if(!scrub.pending()||pane!=FULL||a.stopped||closed||locked||exo==null)return;
            long target=scrub.preview(SystemClock.uptimeMillis());
            feedback.preview(scrub.origin,target,scrub.duration,scrub.direction);
            if(seekWindow==null)preparePreview();
            if(seekWindow!=null)seekWindow.move(target,scrub.duration);
            if(scrub.direction>0?target<scrub.duration-100:target>0)feedback.postOnAnimation(this);
        }
    };
    void cancelSeek(){
        if(!scrub.pending())return;
        boolean resume=scrub.resume;
        closeSeekWindow();
        scrub.cancel();feedback.clear();hideNote();
        if(exo!=null&&!closed&&!locked&&exo.getPlaybackState()==Player.STATE_ENDED)
            exo.seekTo(Math.min(scrub.origin,scrub.duration-100));
        if(resume&&exo!=null&&!closed&&!locked&&!a.stopped&&!sleep.due(now()))exo.play();
        syncPause();
    }
    private void navigate(int key){
        boolean left=key==KEYCODE_DPAD_LEFT,right=key==KEYCODE_DPAD_RIGHT;
        boolean up=key==KEYCODE_DPAD_UP,down=key==KEYCODE_DPAD_DOWN;
        boolean page=key==KEYCODE_PAGE_UP||key==KEYCODE_PAGE_DOWN;
        int d=left||up||key==KEYCODE_PAGE_UP?-1:1;
        if(pane==SIMILAR){
            if(left)closeDrawer();else if(up||down)choose(focus+d);
            return;
        }
        if(pane==CONTROLS){if(left||right)choose(focus+d);else if(up||down)choose(up?settingsSlot:episodesSlot);return;}
        if(pane==ERROR||pane==END||pane==REST){if(left||right)choose(focus+d);return;}
        if(pane==EPISODES){
            if(focus<tools&&!page){
                if(left||right)choose(Remote.move(focus,d,tools));
                else if(down)choose(tools+pick-pickFirst);
                return;
            }
            if(up&&grid.top(pick,3)){choose(pickerTool());return;}
            int n=pageFocus.move(grid,pick,d,left||right,page,3);
            if(grid.page(n)!=grid.page(pick))picker(n);else {pick=n;choose(tools+n-pickFirst);}
            return;
        }
        if(pane==SEASONS||pane==RANGE){
            boolean seasons=pane==SEASONS;
            int count=seasons?show.seasons.size():pageCount(),batch=seasons?18:EpisodePages.RANGE_BATCH;
            int n=page?(seasons?seasonWindow:rangeWindow).move(group+focus,d,count,batch):
                PlayerSeek.move(group+focus,count,d,left||right,false,seasons?3:EpisodePages.RANGE_COLUMNS,batch);
            if(seasons)seasons(n);else{digits="";ranges(n);}
            return;
        }
        if(pane==ASPECT){
            if(!page)choose(PlayerSeek.picture(focus,d,left||right,choices.size()));
            return;
        }
        if(pane==QUALITY&&online()&&!left&&!right){
            int n=Remote.move(group+focus,page?d*8:d,ticket.options.size());
            if(n/8!=group/8)quality(n);else choose(n-group);
            return;
        }
        if(left)back();
        else if(right&&pane==SETTINGS&&focus!=autoSlot)choices.get(focus).performClick();
        else if(up||down)choose(focus+d);
    }
    boolean key(KeyEvent e) {
        int key=e.getKeyCode();
        if(key==KEYCODE_VOLUME_UP||key==KEYCODE_VOLUME_DOWN||key==KEYCODE_VOLUME_MUTE)return false;
        boolean down=e.getAction()==ACTION_DOWN;
        int repeats=e.getRepeatCount();
        boolean enter=key==KEYCODE_DPAD_CENTER||key==KEYCODE_ENTER||key==KEYCODE_NUMPAD_ENTER;
        boolean exitKey=key==KEYCODE_BACK||key==KEYCODE_ESCAPE||key==KEYCODE_DEL;
        if(locked){
            if(!down&&!e.isCanceled()&&(exitKey||enter))close(true);
            return true;
        }
        if(exo==null)return false;
        if(e.isCanceled()){cancelSeek();return true;}
        if(exitKey){
            if(scrub.back(down,repeats>0)){if(down)cancelSeek();return true;}
            if(!down)back();
            return true;
        }
        if(pane==REST){
            if(down&&repeats==0){
                if(enter)choices.get(focus).performClick();
                else if(key==KEYCODE_DPAD_LEFT||key==KEYCODE_DPAD_RIGHT)navigate(key);
            }
            return true;
        }
        if(loadingSeason||busy())return true;
        boolean left=key==KEYCODE_DPAD_LEFT,right=key==KEYCODE_DPAD_RIGHT;
        boolean up=key==KEYCODE_DPAD_UP,dn=key==KEYCODE_DPAD_DOWN,menu=key==KEYCODE_MENU||key==KEYCODE_M;
        if((left||right)&&pane==FULL){
            if(down){
                if(scrub.pending()&&scrub.direction!=(left?-1:1)){cancelSeek();return true;}
                if(scrub.pending()||repeats>0)return true;
                if(!exo.isCurrentMediaItemSeekable()||!scrub.start(exo.getCurrentPosition(),exo.getDuration(),
                        left?-1:1,e.getEventTime(),exo.getPlayWhenReady())){
                    note("此视频暂不支持定位",1300);return true;
                }
                invalidateNext();
                metricPending=false;stall=0;
                hideNote();feedback.clear();
                exo.pause();
                if(locked||exo==null)return true;
                long pressClock=SystemClock.uptimeMillis();
                a.main.postDelayed(preparePreview,scrub.prepareDelay(pressClock));
                feedback.postOnAnimationDelayed(movePointer,scrub.holdDelay(pressClock));
            }else if(scrub.pending()&&scrub.direction==(left?-1:1)){
                closeSeekWindow();
                long target=scrub.release(e.getEventTime());
                feedback.clear();
                if(target!=scrub.origin||exo.getPlaybackState()==Player.STATE_ENDED){
                    seeking=true;
                    exo.seekTo(target);
                    if(locked||exo==null||closed||failed)return true;
                    if(exo.getPlaybackState()==Player.STATE_READY)seeking=false;
                    trace("seek ms="+target);
                    if(pane==FULL)feedback.position(target,scrub.duration);
                }
                if(scrub.resume&&!a.stopped&&!sleep.due(now()))exo.play();
                syncPause();
            }
            return true;
        }
        if(!down)return enter||menu||up||dn||left||right||key==KEYCODE_MEDIA_PLAY_PAUSE;
        if(scrub.pending()){
            if(up||dn||menu)cancelSeek();else return true;
        }
        if(menu){
            if(repeats==0){
                if(drawer())closeDrawer();
                else if(pane==FULL||pane==CONTROLS||pane==END)settings(SPEED);
            }
            return true;
        }
        if(enter){
            if(repeats==0){
                if(pane==FULL)toggle();
                else if(!choices.isEmpty())choices.get(focus).performClick();
            }
            return true;
        }
        int digit=key>=KEYCODE_0&&key<=KEYCODE_9?key-KEYCODE_0:
            key>=KEYCODE_NUMPAD_0&&key<=KEYCODE_NUMPAD_9?key-KEYCODE_NUMPAD_0:-1;
        if(pane==RANGE&&digit>=0){
            if(repeats==0){digits=EpisodePages.append(digits,digit,pageCount());ranges(group+focus);}
            return true;
        }
        switch(key){
            case KEYCODE_SPACE:
            case KEYCODE_MEDIA_PLAY_PAUSE:if(repeats==0)toggle();return true;
            case KEYCODE_MEDIA_PLAY:if(!exo.getPlayWhenReady())toggle();return true;
            case KEYCODE_MEDIA_PAUSE:if(exo.getPlayWhenReady())toggle();return true;
            case KEYCODE_MEDIA_NEXT:if(!failed&&!ended()&&repeats==0)skip(1);return true;
            case KEYCODE_MEDIA_PREVIOUS:if(!failed&&!ended()&&repeats==0)skip(-1);return true;
            case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:
            case KEYCODE_DPAD_LEFT:case KEYCODE_DPAD_RIGHT:
            case KEYCODE_DPAD_UP:case KEYCODE_DPAD_DOWN:
                if(pane==FULL){if(up||dn)controls(up);}
                else navigate(key);
                return true;
            default:return false;
        }
    }
    private void closeDrawer(){
        if(failed){
            boolean picker=pane==EPISODES||pane==RANGE||pane==SEASONS;
            failure();choose(picker?choices.size()-2:1);return;
        }
        if(pane==SIMILAR){endPanel(PlayerMenus.Entry.SIMILAR);return;}
        boolean episodes=pane==EPISODES||pane==SEASONS||pane==RANGE;
        if(ended())endPanel(episodes?PlayerMenus.Entry.EPISODES:PlayerMenus.Entry.SETTINGS);
        else controls(!episodes);
    }
    private void back(){
        if(locked){close(true);return;}
        if(exo==null)return;
        if(scrub.pending()){cancelSeek();return;}
        if(loadingSeason){cancelOpeningSeason();requestSeason++;loadingSeason=false;hideNote();return;}
        if(changingQuality){restoreQuality();return;}
        if(pane==FULL||pane==ERROR||pane==END||pane==REST||restoringQuality){close(true);return;}
        if(failed){closeDrawer();return;}
        if(pane==CONTROLS){full();return;}
        if(pane==RANGE&&!digits.isEmpty()){digits=EpisodePages.erase(digits);ranges(group+focus);return;}
        if(pane==RANGE||pane==SEASONS){picker(pick);choose(pickerTool());return;}
        if(pane==QUALITY||pane==ASPECT||pane==SPEED||pane==TIMER||pane==MEDIA){settings(pane);return;}
        closeDrawer();
    }

    private void release() {
        media=null;videoDecoder=null;
        cancelOpeningSeason();
        cancelWait();invalidateNext();clearTransfer();finishAnimation();
        warmedTicket=false;
        loadId++;requestSeason++;changingQuality=restoringQuality=retryQuality=false;
        loadingSeason=false;
        a.main.removeCallbacks(sleepAlarm);
        closeSeekWindow();
        feedback.clear();
        a.main.removeCallbacks(firstFrameTimeout);
        a.main.removeCallbacks(slow);
        a.main.removeCallbacks(tick);
        a.main.removeCallbacks(hide);
        a.main.removeCallbacks(clearNote);
        root.setKeepScreenOn(false);
        if(viewing!=null)viewing.running(false);
        if(exo==null)return;
        scrub.cancel();
        if(progress!=null)progress.running(false,now());
        save(false,false);
        ExoPlayer engine=exo;
        exo=null;
        engine.clearVideoSurfaceView(surface);
        engine.release();
        trace("player release");
    }
    void background() {
        if(exo==null || closed)return;
        if(firstFrame&&!loading&&!failed)savedPosition=ended()?Math.max(0,exo.getDuration()-100):exo.getCurrentPosition();
        playingBeforeStop=!ended()&&(loading||(scrub.pending()?scrub.resume:exo.getPlayWhenReady()&&!failed));
        release();
        surface.setVisibility(View.GONE);
    }
    void foreground() {
        if(exo!=null || closed || locked)return;
        surface.setVisibility(View.VISIBLE);
        create();
        nextEpisode=false;
        firstFrame=false;
        if(pane!=REST){
            if(sleep.due(now()))stopForTimer();
            else{
                scheduleSleep();
                if(current().online)resolve(playingBeforeStop);
                else prepare(savedPosition,playingBeforeStop);
            }
        }
        metricPending=false;
        a.main.post(tick);
    }
    void close(boolean navigate) {
        if(closed)return;
        closed=true;
        for(SeasonCatalog.Read read:seasonReads)read.cancel();
        seasonReads.clear();supplements.clear();
        sleep.clear();
        if(viewing!=null)viewing.close();
        release();
        a.player=null;
        if(navigate&&a.station==origin&&a.directory==host.account)
            for(Library.VisitHistory visit:additionalVisits)host.publish(visit);
        if(navigate)exit.returnTo(confirmedSeason,confirmedData,confirmedIndex);
    }
}
