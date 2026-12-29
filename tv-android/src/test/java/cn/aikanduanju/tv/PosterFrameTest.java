package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;

public class PosterFrameTest {
    @Test public void smallSurroundIsSmoothedInBothDirectionsWithoutRowWrap(){
        int[] flat={0xff421203,0xff421203};
        PosterFrame.soften(flat,1,2);
        assertArrayEquals(new int[]{0xff421203,0xff421203},flat);
        int[] pixels=new int[15*11];
        pixels[0]=0xffff0000;
        PosterFrame.soften(pixels,15,11);
        assertTrue((pixels[0]&0xff0000)>(pixels[1]&0xff0000));
        assertEquals(pixels[1],pixels[15]);
        assertEquals(0xff000000,pixels[14]);
        assertEquals(0xff000000,pixels[150]);
    }
    private static void covered(PosterFrame f,int w,int h){
        assertTrue(f.dx<=f.left+.01f);
        assertTrue(f.dy<=f.top+.01f);
        assertTrue(f.dx+w*f.scale>=f.right-.01f);
        assertTrue(f.dy+h*f.scale>=f.bottom-.01f);
    }

    @Test public void portraitReservesTitleSpaceInTheHero(){
        PosterFrame p=new PosterFrame(1920,768,1086,1448,true);
        assertTrue(p.soften);
        assertTrue(p.left>1920*.44f);
        assertTrue(p.right>1920*.90f&&p.right<=1920);
        assertTrue(-p.dy/(1448*p.scale)<.08f);
        covered(p,1086,1448);
    }
    @Test public void wideDestinationsKeepTheMiddleOfThePortraitVisible(){
        // Featured, online banner, online tile, recent cards with one to four shows per row.
        int[][] frames={{960,384,1},{440,205,1},{166,90,0},{856,151,1},
            {420,151,1},{275,128,0},{202,128,0}};
        for(int[] box:frames){
            PosterFrame p=new PosterFrame(box[0],box[1],700,1000,box[2]==1);
            assertTrue(p.soften);
            assertTrue(p.left>=0&&p.right<=box[0]+.01f);
            assertTrue(p.dy+1000*p.scale*.12f>=p.top);
            assertTrue(p.dy+1000*p.scale*.70f<=p.bottom);
            assertTrue((p.bottom-p.top)/(1000*p.scale)>=.68f);
            if(box[2]==0)assertEquals(box[0],p.left+p.right,.01f);
            covered(p,700,1000);
        }
    }
    @Test public void optionalFocusCanCorrectALowerSubjectWithoutOverdrawingEdges(){
        PosterFrame p=new PosterFrame(550,256,700,1000,false,.5f,.82f);
        assertTrue(p.dy+820*p.scale>0&&p.dy+820*p.scale<256);
        covered(p,700,1000);
    }
    @Test public void extremePortraitAndThumbnailUseSameArtSurround(){
        PosterFrame thin=new PosterFrame(550,256,480,1200,false);
        assertTrue(thin.soften);
        assertTrue(thin.left>0&&thin.right<550);
        assertTrue((thin.bottom-thin.top)/(1200f*thin.scale)>.68f);
        PosterFrame tiny=new PosterFrame(1920,768,100,140,true);
        assertTrue(tiny.soften);assertTrue(tiny.scale<=3.26f);
        covered(tiny,100,140);
        PosterFrame landscape=new PosterFrame(960,384,1920,1080,true);
        assertFalse(landscape.soften);covered(landscape,1920,1080);
    }
    @Test public void decodingSeparatesThumbCardAndHeroAndBoundsMemory(){
        assertTrue(PosterFrame.tier(96)<PosterFrame.tier(550));
        assertTrue(PosterFrame.tier(550)<PosterFrame.tier(1920));
        assertEquals(2,PosterFrame.sample(1080,1440,PosterFrame.tier(550)));
        assertEquals(1,PosterFrame.sample(1080,1440,PosterFrame.tier(1920)));
        int scale=PosterFrame.sample(8000,12000,1920);
        assertTrue((8000L/scale)*(12000L/scale)<=2_600_000L);
    }
}
