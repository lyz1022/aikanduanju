package cn.aikanduanju.tv;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.SoundPool;
import android.util.Log;
import android.view.View;

/** Short local key contact on menu changes. No audio focus or system volume changes. */
final class RemoteSounds {
    private final SoundPool pool;
    private final int sound;
    private boolean ready;

    static void menuItem(View view){view.setTag(R.id.tv_menu_item,Boolean.TRUE);}
    static boolean isMenuItem(View view){return view!=null&&Boolean.TRUE.equals(view.getTag(R.id.tv_menu_item));}

    RemoteSounds(Context context){
        pool=new SoundPool.Builder().setMaxStreams(1).setAudioAttributes(
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()).build();
        pool.setOnLoadCompleteListener((p,id,result)->ready=result==0);
        sound=pool.load(context,R.raw.tv_move,1);
    }
    void menu(){
        if(!ready)return;
        int stream=pool.play(sound,.5f,.5f,1,0,1f);
        if(BuildConfig.DEBUG&&stream!=0)Log.i("AikanKeys","menu");
    }
    void release(){ready=false;pool.release();}
}
