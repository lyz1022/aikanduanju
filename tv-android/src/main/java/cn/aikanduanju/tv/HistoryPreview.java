package cn.aikanduanju.tv;

import android.graphics.Bitmap;
import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.util.Log;
import android.view.*;
import android.widget.*;
import androidx.annotation.OptIn;
import androidx.media3.common.*;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import androidx.media3.exoplayer.*;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;

// A clipped, lower-volume preview. Never create TvPlayer, Progress or Viewing.
@OptIn(markerClass=UnstableApi.class)
final class HistoryPreview {
    static final float PREVIEW_VOLUME=.70f;
    private final MainActivity a;
    private final PreviewSource.Selection selection=new PreviewSource.Selection();
    private Session active;

    HistoryPreview(MainActivity activity){a=activity;}

    interface Catalog { Library.Detail current(); }
    void select(FrameLayout layer,View tile,Library.Show show,Catalog catalog){
        stop();
        if(a.stopped||a.player!=null||a.station==null||!a.station.television||show==null||tile==null)return;
        Library.Season season=show.latest();
        if(!selection.enter(a.request(),season)||!PreviewSource.eligible(a.directory,season))return;
        active=new Session(layer,tile,season,catalog);
        active.schedule();
    }

    void stop(){
        if(active==null)return;
        Session prior=active;
        active=null;
        prior.close();
    }

    boolean stopForBack(){
        if(active==null||active.finished)return false;
        stop();
        return true;
    }

    private final class Session implements Player.Listener,ViewTreeObserver.OnGlobalFocusChangeListener {
        final FrameLayout layer;
        final View tile;
        final Station origin=a.station;
        final Directory policy=a.directory;
        final Library.Season season;
        final int page=a.request();
        final Runnable start=this::fetch, timeout=this::cancel, finish=this::freeze;
        Station read;
        ExoPlayer player;
        TextureView video;
        ImageView back;
        boolean finished, portrait;
        long first;

        final Catalog catalog;
        Session(FrameLayout parent,View focus,Library.Season selection,Catalog catalog){
            layer=parent;tile=focus;season=selection;
            this.catalog=catalog;
        }
        void schedule(){
            layer.getViewTreeObserver().addOnGlobalFocusChangeListener(this);
            a.main.postDelayed(start,PreviewSource.DWELL_MS);
        }
        @Override public void onGlobalFocusChanged(View old,View next){
            if(next!=tile && (old==tile || next!=null))cancel();
        }
        boolean current(){
            return active==this && !finished && a.current(page) && a.station==origin && a.directory==policy &&
                !a.stopped && a.player==null && layer.isShown() && layer.isAttachedToWindow() &&
                (tile.hasFocus() || tile.isInTouchMode() && a.ui.stage.findFocus()==null);
        }
        void cancel(){if(active==this)stop();}
        void fetch(){
            if(!current()){cancel();return;}
            read=origin.preview();
            Library.Season snapshot=season.copy();
            Library.Detail verified=catalog.current();
            a.main.postDelayed(timeout,12000);
            a.io.execute(()->{
                try{
                    PreviewSource source=PreviewSource.resolve(read,policy,snapshot,verified);
                    a.main.post(()->{
                        if(!current()){cancel();return;}
                        try {prepare(source);}
                        catch(RuntimeException failure){cancel();}
                    });
                }catch(Exception failure){
                    a.main.post(this::cancel);
                }
            });
        }

        void prepare(PreviewSource source){
            Ui ui=a.ui;
            back=ui.put(layer,new ImageView(a),0,0,960,540);
            back.setScaleType(ImageView.ScaleType.CENTER_CROP);
            video=ui.put(layer,new TextureView(a),0,0,960,540);
            layer.setAlpha(0);
            video.setOpaque(false);
            DefaultLoadControl buffer=new DefaultLoadControl.Builder()
                .setBufferDurationsMs(1400,5500,400,900)
                .setTargetBufferBytes(6*1024*1024).setPrioritizeTimeOverSizeThresholds(true).build();
            player=new ExoPlayer.Builder(a)
                .setLoadControl(buffer)
                .setAudioAttributes(AudioAttributes.DEFAULT,true)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new OkHttpDataSource.Factory(read.http)))
                .build();
            player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT,true).build());
            player.setVolume(0f);
            player.setRepeatMode(Player.REPEAT_MODE_OFF);
            player.setVideoTextureView(video);
            player.addListener(this);
            MediaItem.Builder item=new MediaItem.Builder().setUri(origin.address()+source.path)
                .setClippingConfiguration(new MediaItem.ClippingConfiguration.Builder()
                    .setStartPositionMs(source.start).setEndPositionMs(source.end).build());
            if(source.hls)item.setMimeType(MimeTypes.APPLICATION_M3U8);
            if(BuildConfig.DEBUG)Log.i("AikanPreview","clip startMs="+source.start+" endMs="+source.end);
            player.setMediaItem(item.build());
            player.prepare();
            player.play();
        }
        @Override public void onVideoSizeChanged(VideoSize size){
            if(!current()||size.height<1||size.width<1)return;
            Ui ui=a.ui;
            float ratio=size.width*size.pixelWidthHeightRatio/size.height;
            portrait=ratio<1;
            // Keep the picture full-height through the navigation. For wide
            // movies crop the sides symmetrically instead of adding a top bar.
            int w=Math.max(1,Math.round(ratio*540));
            FrameLayout.LayoutParams lp=(FrameLayout.LayoutParams)video.getLayoutParams();
            lp.width=ui.u(w);lp.height=ui.u(540);
            lp.leftMargin=ui.u(w>960?(960-w)/2:Math.min(960-w,700-w/2));
            lp.topMargin=0;
            video.setLayoutParams(lp);
        }
        @Override public void onPlayerError(PlaybackException error){cancel();}
        @Override public void onPlaybackStateChanged(int state){
            if(state==Player.STATE_ENDED && current())freeze();
        }
        @Override public void onRenderedFirstFrame(){
            if(!current()||first!=0)return;
            first=SystemClock.elapsedRealtime();
            player.setVolume(PREVIEW_VOLUME);
            selection.started();
            a.main.removeCallbacks(timeout);
            a.main.postDelayed(finish,PreviewSource.LENGTH_MS);
            video.postOnAnimation(()->{
                if(!current())return;
                try{
                    Bitmap tint=video.getBitmap(16,12);
                    if(tint!=null){back.setImageBitmap(tint);back.setColorFilter(0x6509101a);}
                }catch(IllegalStateException unavailable){ /* The backdrop remains visible. */ }
                if(portrait){
                    FrameLayout.LayoutParams lp=(FrameLayout.LayoutParams)video.getLayoutParams();
                    for(int i=0;i<2;i++){
                        boolean left=i==0;
                        int edge=a.ui.u(22);
                        View shade=new View(a);
                        shade.setBackground(new GradientDrawable(left?GradientDrawable.Orientation.LEFT_RIGHT:
                            GradientDrawable.Orientation.RIGHT_LEFT,new int[]{0x870c1018,0}));
                        FrameLayout.LayoutParams line=new FrameLayout.LayoutParams(edge,lp.height);
                        line.leftMargin=lp.leftMargin+(left?0:lp.width-edge);
                        line.topMargin=lp.topMargin;
                        layer.addView(shade,line);
                    }
                }
                // Bright frames need more contrast than the poster. Keep this
                // gradient on the video layer so it fades in and out with it.
                View navShade=new View(a);
                navShade.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                    new int[]{0x68101217,0x7a101217,0x00101217}));
                a.ui.put(layer,navShade,0,0,960,116);
                if(a.ui.reducedMotion())layer.setAlpha(1f);
                else layer.animate().alpha(1f).setDuration(160).start();
            });
            if(BuildConfig.DEBUG)Log.i("AikanPreview","first frame "+(season.online?"online":"local")+" gain="+player.getVolume());
        }
        void freeze(){
            if(!current()||first==0||video==null){cancel();return;}
            player.pause();
            Bitmap still=null;
            try{
                if(video.isAvailable()&&video.getHeight()>0&&video.getWidth()>0){
                    int height=Math.min(video.getHeight(),540);
                    still=video.getBitmap(Math.max(1,height*video.getWidth()/video.getHeight()),height);
                }
            }catch(IllegalStateException unavailable){ /* Keep the static artwork. */ }
            if(still==null){cancel();return;}
            finished=true;
            ImageView frame=new ImageView(a);
            frame.setScaleType(ImageView.ScaleType.FIT_XY);
            frame.setImageBitmap(still);
            layer.addView(frame,layer.indexOfChild(video),video.getLayoutParams());
            release();
            layer.removeView(video);
            layer.setAlpha(1f);
            if(BuildConfig.DEBUG)Log.i("AikanPreview","stopped ms="+(SystemClock.elapsedRealtime()-first));
        }
        void release(){
            a.main.removeCallbacks(start);a.main.removeCallbacks(timeout);
            a.main.removeCallbacks(finish);
            if(read!=null)read.http.dispatcher().cancelAll();
            if(player!=null){
                player.removeListener(this);
                player.setVolume(0f);
                player.pause();
                player.clearVideoTextureView(video);
                player.release();
                player=null;
                if(BuildConfig.DEBUG)Log.i("AikanPreview","released");
            }
        }
        void close(){
            finished=true;
            if(layer.getViewTreeObserver().isAlive())layer.getViewTreeObserver().removeOnGlobalFocusChangeListener(this);
            layer.animate().cancel();
            release();
            layer.removeAllViews();
        }
    }
}
