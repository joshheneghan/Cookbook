// Food photos, matched to dishes by title/category keywords. Similar dishes
// share a photo (as in the previous cookbook). Photos are real dishes found
// via image search and stored locally in ./assets.

import brownie from "./assets/brownie.jpg";
import cake from "./assets/cake.jpg";
import chickenMain from "./assets/chicken-main.jpg";
import cookies from "./assets/cookies.webp";
import curry from "./assets/curry.webp";
import dumplings from "./assets/dumplings.jpg";
import fajita from "./assets/fajita.jpg";
import garlicBread from "./assets/garlic-bread.jpg";
import lasagne from "./assets/lasagne.jpg";
import pastaCreamy from "./assets/pasta-creamy.jpg";
import pastaTomato from "./assets/pasta-tomato.webp";
import pizza from "./assets/pizza.jpg";
import salad from "./assets/salad.webp";
import soupTomato from "./assets/soup-tomato.webp";
import wraps from "./assets/wraps.webp";

export function thumbFor(title: string, category: string): string {
  const t = title.toLowerCase();
  if (t.includes("soup")) return t.includes("butter chicken") ? curry : soupTomato;
  if (t.includes("brownie")) return brownie;
  if (t.includes("cookie")) return cookies;
  if (t.includes("cake") || t.includes("biscoff")) return cake;
  if (t.includes("dumpling")) return dumplings;
  if (t.includes("lasagn")) return lasagne;
  if (t.includes("fish") || category === "Fish & seafood") return curry;
  if (t.includes("fajita") || t.includes("tortilla bowl")) return fajita;
  if (t.includes("wrap")) return wraps;
  if (t.includes("salad")) return salad;
  if (t.includes("garlic bread") || t.includes("breadstick") || t.includes("knots"))
    return garlicBread;
  if (t.includes("butter chicken") || t.includes("curry")) return curry;
  if (t.includes("pizza") || t.includes("dough") || t.includes("camembert"))
    return pizza;
  if (category === "Soup") return soupTomato;
  if (category === "Desserts & baking")
    return t.includes("chocolate") && !t.includes("cake") ? brownie : cake;
  if (category === "Pizza, bread & snacks") return pizza;
  if (category === "Pasta & noodles") {
    if (
      t.includes("tomato") ||
      t.includes("meatball") ||
      t.includes("lasagna") ||
      t.includes("dumpling")
    )
      return t.includes("dumpling") ? dumplings : pastaTomato;
    return pastaCreamy;
  }
  if (category === "Chicken & mains") {
    if (t.includes("wrap")) return wraps;
    if (t.includes("butter chicken")) return curry;
    return chickenMain;
  }
  return chickenMain;
}
