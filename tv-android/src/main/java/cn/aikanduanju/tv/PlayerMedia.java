package cn.aikanduanju.tv;

import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.annotation.OptIn;
import androidx.annotation.RequiresApi;
import androidx.media3.common.Format;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DecoderCounters;
import androidx.media3.exoplayer.ExoPlayer;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.util.Locale;
import java.util.Objects;

import static cn.aikanduanju.tv.Ui.*;

/** The active video track only. Reading the drawer never opens a second media request. */
@OptIn(markerClass=UnstableApi.class)
final class PlayerMedia {
    static final String UNKNOWN="未提供";
    private static final int X=PlayerMenus.RAIL_X+6, WIDTH=220;
    private final MainActivity activity;
    private final TextView resolution,codec,rate,bitrate,decoder,mode,rendered,dropped;
    private Format format;
    private String decoderName;

    PlayerMedia(MainActivity a,Ui ui,FrameLayout parent){
        activity=a;
        resolution=row(ui,parent,"分辨率",76);
        codec=row(ui,parent,"视频编码",116);
        rate=row(ui,parent,"源帧率",156);
        bitrate=row(ui,parent,"视频码率",196);
        ui.put(parent,new View(a),X,249,WIDTH,1).setBackgroundColor(0x25ffffff);
        mode=row(ui,parent,"解码方式",263);
        decoder=ui.label(parent,UNKNOWN,X,298,WIDTH,43,14,INK,false);
        decoder.setMaxLines(2);
        rendered=row(ui,parent,"已渲染",346);
        dropped=row(ui,parent,"丢帧",386);
    }
    private static TextView row(Ui ui,FrameLayout parent,String label,int y){
        ui.label(parent,label,X,y,83,35,15,MUTED,false);
        TextView value=ui.label(parent,UNKNOWN,X+83,y,WIDTH-83,35,15,INK,true);
        value.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        return value;
    }

    void update(ExoPlayer player,String name,boolean playlist){
        Format f=player.getVideoFormat();
        if(format!=f){
            format=f;
            resolution.setText(f==null?UNKNOWN:size(f.width,f.height));
            codec.setText(f==null?UNKNOWN:codecName(f.sampleMimeType));
            rate.setText(f==null?UNKNOWN:frameRate(f.frameRate));
            // For regular MP4 the extractor computes this from the video sample
            // table. A playlist's variant bitrate may include other streams.
            bitrate.setText(f==null?UNKNOWN:videoRate(f.averageBitrate,playlist));
        }
        if(!Objects.equals(decoderName,name)){
            decoderName=name;
            decoder.setText(name==null?UNKNOWN:name);
            mode.setText(UNKNOWN);
            if(name!=null&&Build.VERSION.SDK_INT>=29)lookup(name);
        }
        DecoderCounters counters=player.getVideoDecoderCounters();
        if(counters!=null)counters.ensureUpdated();
        count(rendered,counters==null?-1:counters.renderedOutputBufferCount);
        count(dropped,counters==null?-1:counters.droppedBufferCount);
    }
    private static void count(TextView view,int count){
        String text=count<0?UNKNOWN:count+" 帧";
        if(!text.contentEquals(view.getText()))view.setText(text);
    }
    // Android 10+ declares acceleration support. Never infer it from a vendor prefix.
    @RequiresApi(29)
    private void lookup(String name){
        activity.io.execute(()->{
            try{
                for(MediaCodecInfo info:new MediaCodecList(MediaCodecList.ALL_CODECS).getCodecInfos()){
                    if(info.isEncoder()||!info.getName().equals(name))continue;
                    String type=info.isSoftwareOnly()?"软件解码":info.isHardwareAccelerated()?"硬件解码":UNKNOWN;
                    activity.main.post(()->{
                        if(mode.getParent()!=null&&name.equals(decoderName))mode.setText(type);
                    });
                    return;
                }
            }catch(IllegalStateException|IllegalArgumentException unavailable){/* Keep the active decoder name. */}
        });
    }

    static String size(int width,int height){
        return width>0&&height>0?width+" × "+height:UNKNOWN;
    }
    private static String decimal(double v){
        return new DecimalFormat("0.###",DecimalFormatSymbols.getInstance(Locale.ROOT)).format(v);
    }
    static String frameRate(float fps){
        return fps>0&&!Float.isInfinite(fps)?decimal(fps)+" fps":UNKNOWN;
    }
    static String videoRate(int bps,boolean playlist){
        if(playlist||bps<=0)return UNKNOWN;
        return bps>=1000000?decimal(bps/1000000d)+" Mbps":decimal(bps/1000d)+" kbps";
    }
    static String codecName(String mime){
        if(mime==null)return UNKNOWN;
        switch(mime){
            case "video/avc":return "H.264";
            case "video/hevc":return "H.265";
            case "video/vvc":return "H.266";
            case "video/av01":return "AV1";
            case "video/x-vnd.on2.vp9":return "VP9";
            case "video/x-vnd.on2.vp8":return "VP8";
            case "video/dolby-vision":return "Dolby Vision";
            case "video/mp4v-es":return "MPEG-4";
            case "video/mpeg2":return "MPEG-2";
            default:return UNKNOWN;
        }
    }
}
