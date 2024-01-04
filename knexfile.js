module.exports = {
  dataWarehouse: {
    client: "mysql",
    connection: {
      host: process.env.DATA_WAREHOUSE_IP,
      user: process.env.DW_USER, // rails
      password: process.env.DW_PASSWORD,
      database: `energyprint_production`,
      typeCast: function(field, next) {
        if (field.type == 'TINY' && field.length == 1) {
            return (field.string() == '1'); // 1 = true, 0 = false
        } 
        return next();
      }
    },
  },
};
